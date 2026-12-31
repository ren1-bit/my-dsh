/** Small proxy-aware HTTP layer. Every request uses one EnvHttpProxyAgent. */
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { EnvHttpProxyAgent, interceptors, request } from 'undici'

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

export class HttpError extends Error {
  readonly code: string
  readonly status: number | undefined
  constructor(code: string, message: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface HttpOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string | Buffer
  maxRedirections?: number
  /** Optional per-request timeout for external fetches. Omitted for model gateway requests. */
  timeoutMs?: number
  /** Optional caller abort signal (used by fetch fallback deadline control). */
  signal?: AbortSignal
}

export interface HttpResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const found = headers[name.toLowerCase()]
  if (Array.isArray(found)) return found[0] ?? ''
  return found ?? ''
}

export class HttpClient {
  private readonly dispatcher: EnvHttpProxyAgent

  constructor() {
    // EnvHttpProxyAgent reads HTTP_PROXY/http_proxy, HTTPS_PROXY/https_proxy
    // and NO_PROXY/no_proxy. It is the only dispatcher used by this process,
    // so model and tool requests cannot silently bypass the Runner proxy.
    this.dispatcher = new EnvHttpProxyAgent()
  }

  async request(urlString: string, options: HttpOptions = {}): Promise<HttpResponse> {
    const redirects = options.maxRedirections ?? 0
    const dispatcher = redirects > 0 ? this.dispatcher.compose(interceptors.redirect({ maxRedirections: redirects })) : this.dispatcher
    const timeoutMs = options.timeoutMs === undefined ? undefined : Math.max(1, Math.floor(options.timeoutMs))
    const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
    const signal = options.signal === undefined ? timeoutSignal : timeoutSignal === undefined ? options.signal : AbortSignal.any([options.signal, timeoutSignal])
    const abortCode = (): string | undefined => {
      if (options.signal?.aborted === true) return 'HTTP_ABORTED'
      if (timeoutSignal?.aborted === true) return 'HTTP_TIMEOUT'
      return undefined
    }
    let response
    try {
      // Model gateway requests omit timeoutMs and run to completion so the
      // platform always receives a complete response and settles token usage.
      // External fetch/search callers pass a bounded timeoutMs.
      response = await request(urlString, {
        method: options.method ?? 'GET',
        headers: {
          'user-agent': DEFAULT_USER_AGENT,
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'accept-encoding': 'gzip, br, deflate',
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: options.body }),
        ...(signal === undefined ? {} : { signal }),
        ...(timeoutMs === undefined ? {} : { headersTimeout: timeoutMs, bodyTimeout: timeoutMs }),
        dispatcher,
      })
    } catch (error) {
      const aborted = abortCode()
      if (aborted !== undefined) throw new HttpError(aborted, aborted === 'HTTP_TIMEOUT' ? `request timed out after ${timeoutMs}ms` : 'request aborted')
      const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined
      const message = error instanceof Error ? error.message : String(error)
      if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT' || /timeout/iu.test(message)) {
        throw new HttpError('HTTP_TIMEOUT', `${code === undefined ? '' : `${code}: `}${message}`.slice(0, 1000))
      }
      throw new HttpError('HTTP_TRANSPORT_ERROR', `${code === undefined ? '' : `${code}: `}${message}`.slice(0, 1000))
    }
    const headers = response.headers as Record<string, string | string[] | undefined>
    if (response.statusCode < 200 || response.statusCode >= 300) {
      // Consume the complete error body so the connection is not truncated;
      // the caller gets only status/code, never a raw third-party error page.
      try { for await (const _chunk of response.body) { /* consume fully */ } } catch { /* ignore body-read failures for an already failed response */ }
      throw new HttpError(`HTTP_${response.statusCode}`, `HTTP ${response.statusCode}`, response.statusCode)
    }
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const chunk of response.body) {
        const bytes = Buffer.from(chunk)
        total += bytes.byteLength
        chunks.push(bytes)
      }
    } catch (error) {
      const aborted = abortCode()
      if (aborted !== undefined) throw new HttpError(aborted, aborted === 'HTTP_TIMEOUT' ? `response body timed out after ${timeoutMs}ms` : 'response body aborted')
      const message = error instanceof Error ? error.message : String(error)
      throw new HttpError('HTTP_BODY_ERROR', `response body failed: ${message}`.slice(0, 1000))
    }
    let body = Buffer.concat(chunks, total)
    const encoding = headerValue(headers, 'content-encoding').toLowerCase().split(',')[0]!.trim()
    if (encoding !== '' && encoding !== 'identity') {
      try {
        if (encoding === 'gzip' || encoding === 'x-gzip') body = gunzipSync(body)
        else if (encoding === 'br') body = brotliDecompressSync(body)
        else if (encoding === 'deflate') body = inflateSync(body)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new HttpError('HTTP_BODY_ERROR', `failed to decompress ${encoding} response: ${message}`.slice(0, 1000))
      }
    }
    return { status: response.statusCode, headers, body }
  }

  async close(): Promise<void> {
    // All model requests have completed before shutdown; destroy any lingering
    // external fetch/fallback sockets so an abandoned slow source cannot keep
    // the process alive after the final answer is ready.
    try { await this.dispatcher.destroy() } catch { /* process is exiting after the task */ }
  }
}
