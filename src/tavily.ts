/** Optional Tavily search/extract client with bounded per-request timeouts. */
import { HttpError, HttpClient } from './http.ts'
import { MAX_FETCH_CHARS, MAX_SYNONYM_REWRITES, QUERY_SIMILARITY_THRESHOLD, TAVILY_API_KEY, TAVILY_DEFAULT_BASE_URL, TAVILY_MAX_EXTRACT_URLS, TAVILY_MAX_RESULTS, TAVILY_REQUEST_TIMEOUT_MS } from './config.ts'
import { extractDate, normalizeQuery, querySimilarity } from './search.ts'

export interface TavilyConfig { apiKey: string; baseUrl: string; timeoutMs: number }
export interface TavilySearchOptions {
  maxResults?: number
  searchDepth?: 'basic' | 'advanced'
  topic?: 'general' | 'news' | 'finance'
  days?: number
  includeAnswer?: boolean
  includeDomains?: string[]
  excludeDomains?: string[]
}
export interface TavilySearchResult { title: string; url: string; snippet?: string; date?: string; score?: number }
export interface TavilySearchResponse { results: TavilySearchResult[]; answer?: string; responseTime?: number }
export interface TavilyExtractOptions { extractDepth?: 'basic' | 'advanced' }
export interface TavilyExtractResult { url: string; content: string; truncated: boolean; encodingWarning?: string }
export interface TavilyExtractResponse { results: TavilyExtractResult[]; failed: { url: string; error: string }[]; responseTime?: number }

export class TavilyError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function looksGarbled(text: string): boolean {
  if (text === '') return false
  const sample = text.slice(0, 4000)
  let suspicious = 0
  for (const char of sample) {
    const code = char.codePointAt(0) ?? 0
    if (char === '\uFFFD' || (code >= 0xE000 && code <= 0xF8FF) || (code < 0x20 && char !== '\n' && char !== '\r' && char !== '\t')) suspicious += 1
  }
  return suspicious / sample.length >= 0.01
}

/** Track Tavily queries so exact and near-identical rewrites do not burn the soft budget. */
export class TavilyQueryTracker {
  private readonly seen: string[] = []
  private readonly clusters: { normalized: string; rewrites: number }[] = []

  /**
   * Return a rejection reason when a query repeats exactly or exceeds the rewrite limit.
   * @param query Candidate search query.
   * @returns Rejection message, or undefined when the query is fresh enough.
   */
  duplicateReason(query: string): string | undefined {
    const normalized = normalizeQuery(query)
    if (normalized === '') return undefined
    for (const previous of this.seen) {
      if (previous === normalized) return `query "${query.slice(0, 80)}" was already searched with tavily_search; do not repeat the exact same query; change the search strategy or use existing evidence`
    }
    const cluster = this.bestCluster(normalized)
    if (cluster !== undefined && cluster.rewrites >= MAX_SYNONYM_REWRITES) {
      return `tavily_search near-duplicate limit (${MAX_SYNONYM_REWRITES}) reached for "${cluster.normalized.slice(0, 80)}"; stop rewording the same query and answer from existing evidence or switch to a different tool`
    }
    return undefined
  }

  /**
   * Record an executed query.
   * @param query Search query that was sent to Tavily.
   */
  record(query: string): void {
    const normalized = normalizeQuery(query)
    if (normalized === '') return
    const cluster = this.bestCluster(normalized)
    if (cluster !== undefined) cluster.rewrites += 1
    else this.clusters.push({ normalized, rewrites: 0 })
    this.seen.push(normalized)
  }

  private bestCluster(normalized: string): { normalized: string; rewrites: number } | undefined {
    let best: { cluster: { normalized: string; rewrites: number }; similarity: number } | undefined
    for (const cluster of this.clusters) {
      const similarity = querySimilarity(cluster.normalized, normalized)
      if (similarity >= QUERY_SIMILARITY_THRESHOLD && (best === undefined || similarity > best.similarity)) best = { cluster, similarity }
    }
    return best?.cluster
  }
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.min(60_000, Math.max(500, Math.floor(parsed)))
}

/**
 * Resolve Tavily configuration from the environment.
 * Returns undefined when no API key is set so legacy retrieval tools keep working unchanged.
 * @param env Environment variables to inspect.
 * @returns Parsed configuration, or undefined when Tavily is not configured.
 */
export function resolveTavilyConfig(env: NodeJS.ProcessEnv = process.env): TavilyConfig | undefined {
  const rawEnvKey = env.TAVILY_API_KEY !== undefined ? env.TAVILY_API_KEY : env.MY_DSH_TAVILY_API_KEY
  const apiKey = rawEnvKey !== undefined ? rawEnvKey.trim() : TAVILY_API_KEY.trim()
  if (apiKey === '') return undefined
  const rawBase = (env.MY_DSH_TAVILY_BASE_URL ?? TAVILY_DEFAULT_BASE_URL).trim().replace(/\/+$/u, '')
  let base: URL
  try { base = new URL(rawBase) } catch { throw new Error('MY_DSH_TAVILY_BASE_URL must be an absolute http(s) URL') }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('MY_DSH_TAVILY_BASE_URL must use http or https')
  const timeoutMs = parseTimeout(env.MY_DSH_TAVILY_TIMEOUT_MS) ?? TAVILY_REQUEST_TIMEOUT_MS
  return { apiKey, baseUrl: rawBase, timeoutMs }
}

/** Thin client for Tavily /search and /extract using the shared proxy-aware HttpClient. */
export class TavilyClient {
  readonly timeoutMs: number
  private readonly apiKey: string
  private readonly baseUrl: string

  constructor(private readonly http: HttpClient, config: TavilyConfig) {
    this.apiKey = config.apiKey
    this.baseUrl = config.baseUrl
    this.timeoutMs = config.timeoutMs
  }

  private async post(path: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const bounded = Math.max(1, Math.floor(timeoutMs ?? this.timeoutMs))
    let response
    try {
      response = await this.http.request(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: bounded,
      })
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.code === 'HTTP_TIMEOUT' || error.code === 'HTTP_ABORTED') throw new TavilyError('TAVILY_TIMEOUT', `Tavily request exceeded the ${bounded}ms timeout`)
        if (error.status === 401 || error.status === 403) throw new TavilyError('TAVILY_AUTH_FAILED', `Tavily rejected the API key (HTTP ${error.status}); check TAVILY_API_KEY`)
        if (error.status === 429) throw new TavilyError('TAVILY_RATE_LIMITED', 'Tavily rate limit reached (HTTP 429); retry later or use web_search/web_fetch')
        if (error.status !== undefined && error.status >= 500) throw new TavilyError('TAVILY_UNAVAILABLE', `Tavily service error (HTTP ${error.status}); use web_search/web_fetch instead`)
        throw new TavilyError('TAVILY_REQUEST_FAILED', `Tavily request failed (${error.code})`)
      }
      throw new TavilyError('TAVILY_REQUEST_FAILED', error instanceof Error ? error.message.slice(0, 400) : 'Tavily request failed')
    }
    let parsed: unknown
    try { parsed = JSON.parse(response.body.toString('utf8')) } catch { throw new TavilyError('TAVILY_INVALID_RESPONSE', 'Tavily returned a non-JSON response') }
    if (!isObject(parsed)) throw new TavilyError('TAVILY_INVALID_RESPONSE', 'Tavily returned an unexpected JSON value')
    return parsed
  }

  /**
   * Run a Tavily web search.
   * @param query Search query.
   * @param options Optional search parameters.
   * @param timeoutMs Optional timeout override clamped by the caller to the task budget.
   * @returns Bounded search results.
   */
  async search(query: string, options: TavilySearchOptions = {}, timeoutMs?: number): Promise<TavilySearchResponse> {
    const maxResults = Math.min(TAVILY_MAX_RESULTS, Math.max(1, Math.floor(options.maxResults ?? TAVILY_MAX_RESULTS)))
    const payload: Record<string, unknown> = {
      query,
      search_depth: options.searchDepth ?? 'basic',
      topic: options.topic ?? 'general',
      max_results: maxResults,
      include_answer: options.includeAnswer ?? false,
      include_raw_content: false,
      include_images: false,
    }
    if (options.days !== undefined) payload.days = options.days
    if (options.includeDomains !== undefined && options.includeDomains.length > 0) payload.include_domains = options.includeDomains
    if (options.excludeDomains !== undefined && options.excludeDomains.length > 0) payload.exclude_domains = options.excludeDomains
    const data = await this.post('/search', payload, timeoutMs)
    const rawResults = Array.isArray(data.results) ? data.results : []
    const results: TavilySearchResult[] = []
    for (const raw of rawResults) {
      if (!isObject(raw)) continue
      const url = typeof raw.url === 'string' ? raw.url.trim() : ''
      const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/gu, ' ').trim() : ''
      if (url === '' || title === '') continue
      const content = typeof raw.content === 'string' ? raw.content.replace(/\s+/gu, ' ').trim() : ''
      const date = typeof raw.published_date === 'string' && raw.published_date !== ''
        ? (extractDate(raw.published_date) ?? raw.published_date.replace(/\s+/gu, ' ').trim().slice(0, 40))
        : undefined
      results.push({
        title: title.slice(0, 200),
        url: url.slice(0, 800),
        ...(content === '' ? {} : { snippet: content.slice(0, 400) }),
        ...(date === undefined ? {} : { date }),
        ...(typeof raw.score === 'number' && Number.isFinite(raw.score) ? { score: raw.score } : {}),
      })
      if (results.length >= maxResults) break
    }
    if (results.length === 0) throw new TavilyError('TAVILY_NO_RESULTS', 'Tavily returned no results for this query')
    const answer = typeof data.answer === 'string' && data.answer.trim() !== '' ? data.answer.trim().slice(0, 1500) : undefined
    return {
      results,
      ...(answer === undefined ? {} : { answer }),
      ...(typeof data.response_time === 'number' && Number.isFinite(data.response_time) ? { responseTime: data.response_time } : {}),
    }
  }

  /**
   * Extract readable content from public URLs with Tavily.
   * @param urls Absolute http(s) URLs to extract.
   * @param options Optional extraction parameters.
   * @param timeoutMs Optional timeout override clamped by the caller to the task budget.
   * @returns Bounded extracted content and per-URL failures.
   */
  async extract(urls: readonly string[], options: TavilyExtractOptions = {}, timeoutMs?: number): Promise<TavilyExtractResponse> {
    const selected = urls.slice(0, TAVILY_MAX_EXTRACT_URLS)
    const data = await this.post('/extract', {
      urls: selected,
      extract_depth: options.extractDepth ?? 'basic',
      include_images: false,
    }, timeoutMs)
    const results: TavilyExtractResult[] = []
    if (Array.isArray(data.results)) {
      for (const raw of data.results) {
        if (!isObject(raw) || typeof raw.url !== 'string') continue
        const normalized = (typeof raw.raw_content === 'string' ? raw.raw_content : '').replace(/\r\n/gu, '\n').trim()
        const content = normalized.slice(0, MAX_FETCH_CHARS)
        const encodingWarning = looksGarbled(content) ? 'content contains garbled or replacement characters; treat it as unreliable and prefer another source' : undefined
        results.push({
          url: raw.url,
          content,
          truncated: normalized.length > MAX_FETCH_CHARS,
          ...(encodingWarning === undefined ? {} : { encodingWarning }),
        })
      }
    }
    const failed: { url: string; error: string }[] = []
    if (Array.isArray(data.failed_results)) {
      for (const raw of data.failed_results) {
        if (!isObject(raw) || typeof raw.url !== 'string') continue
        failed.push({ url: raw.url, error: (typeof raw.error === 'string' ? raw.error : 'extract failed').replace(/\s+/gu, ' ').trim().slice(0, 200) })
      }
    }
    if (results.length === 0) {
      const detail = failed.length === 0 ? '' : `: ${failed.map(item => `${item.url}: ${item.error}`).join('; ').slice(0, 400)}`
      throw new TavilyError('TAVILY_EXTRACT_FAILED', `Tavily could not extract any URL${detail}`)
    }
    return {
      results,
      failed,
      ...(typeof data.response_time === 'number' && Number.isFinite(data.response_time) ? { responseTime: data.response_time } : {}),
    }
  }
}
