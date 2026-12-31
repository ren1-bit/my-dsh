/** Grouped, generic tools for my-dsh with tool-layer path and host safety boundaries. */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CIPHER_CHECKLIST, DecodeError, decodeLocal, decryptXor } from './decode.ts'
import { HttpError, HttpClient, headerValue } from './http.ts'
import { SearchClient, SearchError } from './search.ts'
import { TavilyClient, TavilyError } from './tavily.ts'
import { FETCH_MAX_RETRIES, FETCH_REQUEST_TIMEOUT_MS, FETCH_RETRY_BACKOFF_MS, HOST_FAILURE_THRESHOLD, JS_EXEC_TIMEOUT_MS, MAX_FETCH_CHARS, MAX_READ_CHARS, MAX_TOOL_RESULT_CHARS, MIN_FETCH_TIME_MS, TAVILY_DEFAULT_RESULTS, TAVILY_MAX_EXTRACT_URLS, TAVILY_MAX_RESULTS } from './config.ts'
import { runJs } from './sandbox.ts'
import { getSkill, skillCatalog, type ToolGroup } from './skills.ts'
import { expandRecipeApi, extractRecipeText, matchRecipe, type SourceRecipe } from './recipes.ts'

export class ToolError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

export interface OutputRecord { path: string; absolute: string; bytes: number; summary: string }
export interface ToolImage { dataUrl: string; label: string }
export interface ToolExecution { content: string; images?: ToolImage[] }

export interface ToolContext {
  cwd: string
  runDir: string
  attachmentDir: string
  http: HttpClient
  search: SearchClient
  /** Optional Tavily client; present only when TAVILY_API_KEY is configured. */
  tavily?: TavilyClient
  recipes: readonly SourceRecipe[]
  outputs: Map<string, OutputRecord>
  todos: { content: string; status: string }[]
  hostFailures: Map<string, number>
  loadedSkills: Set<string>
  loadedGroups: Set<ToolGroup>
  fetchedUrls: Map<string, boolean>
  /** Tool time budget deadline (Unix ms); external fetch/search requests clamp to it. */
  deadlineAt?: number
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function remainingToolMs(ctx: ToolContext): number {
  return ctx.deadlineAt === undefined ? Number.POSITIVE_INFINITY : ctx.deadlineAt - Date.now()
}

export const TOOL_DEFINITIONS = [
  { type: 'function', function: { name: 'load_skill', description: `Load optional task guidance by name and enable its tool group. Skills: ${skillCatalog()}`, parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill id from the description.' } }, required: ['name'], additionalProperties: false } } },
  { type: 'function', function: { name: 'todo_write', description: 'Optional short plan/todo list for multi-step work.', parameters: { type: 'object', properties: { todos: { type: 'array', maxItems: 50, items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['content', 'status'], additionalProperties: false } } }, required: ['todos'], additionalProperties: false } } },
  { type: 'function', function: { name: 'read', description: 'Read a UTF-8 text file with line numbers. Use offset and limit (lines) for large files. Paths are limited to the task workspace and downloaded attachments; .my-dsh state and tool-results are rejected.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'read_image', description: 'Read a local PNG, JPEG, WebP or GIF image from the task workspace or attachments into the conversation.', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'glob', description: 'List files in the task workspace matching a glob pattern such as **/*.txt. Read-only; reserved state directories are never listed.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'Optional subdirectory inside the workspace.' } }, required: ['pattern'], additionalProperties: false } } },
  { type: 'function', function: { name: 'grep', description: 'Search UTF-8 text files in the task workspace with a regular expression. Read-only; reserved state directories are rejected.', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'Optional file or subdirectory inside the workspace.' }, glob: { type: 'string', description: 'Optional filename glob filter.' }, flags: { type: 'string', description: 'Optional regex flags i and/or m.' }, max_results: { type: 'integer' } }, required: ['pattern'], additionalProperties: false } } },
  { type: 'function', function: { name: 'write_file', description: 'Create or overwrite a text result file inside the task workspace ONLY when the user asks to produce a file (for example answer.txt). path is relative to the workspace.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } },
  { type: 'function', function: { name: 'web_search', description: 'Search the public web. Returns at most 10 concise results with title, URL and snippet. Duplicate or near-identical queries are rejected; use a meaningfully different query or change strategy.', parameters: { type: 'object', properties: { query: { type: 'string', description: 'A concise search query.' } }, required: ['query'], additionalProperties: false } } },
  { type: 'function', function: { name: 'web_fetch', description: 'Fetch one public http(s) URL and return bounded readable text plus structured fields. Supports HTML, plain text, JSON, XML/RSS/Atom, CSV. Optional user_agent, referer, accept headers and an optional configured recipe name are honored. After two consecutive failures a host is blocked.', parameters: { type: 'object', properties: { url: { type: 'string' }, user_agent: { type: 'string' }, referer: { type: 'string' }, accept: { type: 'string' }, recipe: { type: 'string', description: 'Optional configured source recipe id.' } }, required: ['url'], additionalProperties: false } } },
  { type: 'function', function: { name: 'tavily_search', description: 'Search the public web through Tavily when configured. More stable than scraping search engines and bounded by a per-request timeout. Returns up to 10 results with title, URL, snippet and date. Duplicate or near-identical queries are rejected without consuming budget; use max_results 5-6 unless more is truly needed. web_search remains available as a fallback.', parameters: { type: 'object', properties: { query: { type: 'string', description: 'A concise search query.' }, max_results: { type: 'integer', description: 'Number of results from 1 to 10, default 6; prefer 5-6.' }, search_depth: { type: 'string', enum: ['basic', 'advanced'], description: 'Search depth; basic is faster.' }, topic: { type: 'string', enum: ['general', 'news', 'finance'], description: 'Optional topic filter.' }, days: { type: 'integer', description: 'Optional recent-days filter for news.' }, include_answer: { type: 'boolean', description: 'Also request a short synthesized answer.' } }, required: ['query'], additionalProperties: false } } },
  { type: 'function', function: { name: 'tavily_extract', description: 'Extract clean readable text from up to 5 public http(s) URLs through Tavily when configured. Bounded by a per-request timeout and returns per-URL text or failure reasons. web_fetch remains available as a fallback.', parameters: { type: 'object', properties: { urls: { type: 'array', maxItems: 5, items: { type: 'string' }, description: 'Absolute http(s) URLs to extract.' }, extract_depth: { type: 'string', enum: ['basic', 'advanced'], description: 'Extraction depth; basic is faster.' } }, required: ['urls'], additionalProperties: false } } },
  { type: 'function', function: { name: 'js_exec', description: 'Run pure JavaScript in an isolated in-process sandbox with no file, network, process, or environment access. Return a value with return; console output is captured. Helpers: atob/btoa, utf8Encode/utf8Decode, hexEncode/hexDecode, base32Encode/base32Decode, base58Encode/base58Decode, morseEncode/morseDecode, inflateRaw, unzlib, gunzip. Use for encodings, ciphers, parsing, or numeric tasks not covered by decode/decrypt.', parameters: { type: 'object', properties: { code: { type: 'string', description: 'JavaScript function body; use return for the result.' }, timeout_ms: { type: 'integer', description: 'Optional execution timeout in milliseconds.' } }, required: ['code'], additionalProperties: false } } },
  { type: 'function', function: { name: 'decode', description: 'Compatibility entry for simple encodings (base64/hex/URL/ROT13/Caesar) that also returns a classical-cipher feature checklist. For any unknown or classical cipher, use the checklist to write a js_exec brute-force decoder (Base32/Base58/Base85, Vigenere, Morse, Bacon, Rail Fence, Columnar, Affine, Atbash, XOR, nested layers) and self-check candidates.', parameters: { type: 'object', properties: { operation: { type: 'string', enum: ['base64_decode', 'base64_encode', 'hex_decode', 'hex_encode', 'url_decode', 'url_encode', 'rot13', 'caesar'] }, input: { type: 'string' }, shift: { type: 'integer', description: 'Caesar shift, default 13.' } }, required: ['operation', 'input'], additionalProperties: false } } },
  { type: 'function', function: { name: 'decrypt', description: 'Compatibility entry for repeating-key XOR that also returns a classical-cipher feature checklist. For unknown ciphers, write a js_exec brute-force decoder using the checklist and self-check candidates for readable text or flag formats.', parameters: { type: 'object', properties: { method: { type: 'string', enum: ['xor'] }, input: { type: 'string' }, key: { type: 'string' }, encoding: { type: 'string', enum: ['utf8', 'hex', 'base64'] } }, required: ['method', 'input', 'key'], additionalProperties: false } } },
] as const

export type ToolDefinition = (typeof TOOL_DEFINITIONS)[number]

export const TOOL_GROUPS: Record<ToolGroup, readonly string[]> = {
  meta: ['load_skill'],
  plan: ['todo_write'],
  files: ['read', 'read_image', 'glob', 'grep', 'write_file'],
  web: ['web_search', 'web_fetch', 'tavily_search', 'tavily_extract'],
  code: ['js_exec', 'decode', 'decrypt'],
}

const GROUP_ORDER: readonly ToolGroup[] = ['meta', 'plan', 'files', 'web', 'code']

/**
 * Return only the tool definitions belonging to the active groups, in stable order.
 * @param groups Active tool groups.
 * @param options Set `tavily: true` only when a Tavily API key is configured.
 * @returns Tool definitions for the next model request.
 */
export function selectToolDefinitions(groups: Iterable<ToolGroup>, options: { tavily?: boolean } = {}): ToolDefinition[] {
  const active = new Set(groups)
  const names = new Set<string>()
  for (const group of GROUP_ORDER) if (active.has(group)) for (const name of TOOL_GROUPS[group]) names.add(name)
  return TOOL_DEFINITIONS.filter(tool => {
    const name = tool.function.name
    if ((name === 'tavily_search' || name === 'tavily_extract') && options.tavily !== true) return false
    return names.has(name)
  })
}

export function errorJson(code: string, message: string): ToolExecution {
  return { content: JSON.stringify({ ok: false, error: { code, message: message.replace(/\s+/gu, ' ').trim().slice(0, 500) } }) }
}

function errorJsonWithQuery(code: string, message: string, query: string): ToolExecution {
  return { content: JSON.stringify({ ok: false, query, error: { code, message: message.replace(/\s+/gu, ' ').trim().slice(0, 500) } }) }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function obj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ToolError('INVALID_ARGUMENTS', 'tool arguments must be a JSON object')
  return value as Record<string, unknown>
}

function str(value: unknown, name: string, max = 16_384): string {
  if (typeof value !== 'string') throw new ToolError('INVALID_ARGUMENTS', `${name} must be a string`)
  if (value.length > max) throw new ToolError('INVALID_ARGUMENTS', `${name} exceeds ${max} characters`)
  return value
}

function integer(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ToolError('INVALID_ARGUMENTS', `${name} must be an integer from ${min} to ${max}`)
  return value
}

function enumValue<T extends string>(value: unknown, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback
  const match = allowed.find(item => item === value)
  if (match === undefined) throw new ToolError('INVALID_ARGUMENTS', `${name} must be one of: ${allowed.join(', ')}`)
  return match
}

export function inside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function isReservedWorkspacePath(ctx: ToolContext, full: string): boolean {
  if (!inside(ctx.cwd, full)) return false
  const rel = relative(ctx.cwd, full).split(sep).join('/')
  return rel === '.my-dsh' || rel.startsWith('.my-dsh/')
}

/** Reject reserved state paths at the tool layer, independent of prompt wording. */
export function allowedInputPath(ctx: ToolContext, value: unknown): string {
  const raw = str(value, 'file_path', 2000).trim()
  if (raw === '') throw new ToolError('INVALID_ARGUMENTS', 'file_path must not be empty')
  const full = resolve(ctx.cwd, raw)
  const inWorkspace = inside(ctx.cwd, full) && !isReservedWorkspacePath(ctx, full)
  const inAttachments = ctx.attachmentDir !== '' && inside(ctx.attachmentDir, full)
  if (!inWorkspace && !inAttachments) throw new ToolError('PATH_NOT_ALLOWED', 'path is outside the task workspace and attachments, or points into reserved .my-dsh/tool-results state')
  if (existsSync(full) && lstatSync(full).isSymbolicLink()) throw new ToolError('PATH_NOT_ALLOWED', 'symbolic links are not readable by tools')
  return full
}

function workspacePath(ctx: ToolContext, raw: string): string {
  const full = resolve(ctx.cwd, raw)
  if (!inside(ctx.cwd, full)) throw new ToolError('PATH_NOT_ALLOWED', 'path must stay inside the task workspace')
  if (isReservedWorkspacePath(ctx, full)) throw new ToolError('PATH_NOT_ALLOWED', 'the .my-dsh state directory is reserved')
  if (existsSync(full) && lstatSync(full).isSymbolicLink()) throw new ToolError('PATH_NOT_ALLOWED', 'symbolic links are not accessible by tools')
  return full
}

function decodedUtf8(buffer: Buffer): string | undefined {
  if (buffer.subarray(0, 8192).includes(0)) return undefined
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return undefined }
}

function clip(value: string, max: number): string { return value.length <= max ? value : `${value.slice(0, max - 1)}…` }

function decodeEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', copy: '©', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’' }
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/giu, (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (dec !== undefined) return String.fromCodePoint(Number.parseInt(dec, 10))
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16))
    return named[name?.toLowerCase() ?? ''] ?? whole
  })
}

/** Convert HTML to bounded readable text without returning scripts/styles/navigation. */
export function readableHtml(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/gu, ' ')
  text = text.replace(/<(script|style|noscript|svg|template|nav|footer|aside)\b[\s\S]*?<\/\1\s*>/giu, ' ')
  text = text.replace(/<\/?(?:p|div|section|article|main|h[1-6]|li|tr|table|ul|ol|br|hr|blockquote|pre)\b[^>]*>/giu, '\n')
  text = text.replace(/<[^>]*>/gu, ' ')
  text = decodeEntities(text).replace(/\r\n?/gu, '\n')
  return text.split('\n').map(line => line.replace(/[ \t\f\v]+/gu, ' ').trim()).filter(Boolean).join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

/** Convert XML/RSS/Atom to readable text without scripts. */
export function readableXml(xml: string): string {
  let text = xml.replace(/<!--[\s\S]*?-->/gu, ' ').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')
  text = text.replace(/<\?[\s\S]*?\?>/gu, ' ').replace(/<[^>]*>/gu, '\n')
  return decodeEntities(text).replace(/\r\n?/gu, '\n').split('\n').map(line => line.trim()).filter(Boolean).join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

function extractTitle(html: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(html)
  return match === null ? '' : decodeEntities(match[1] ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300)
}

function extractLinks(html: string, baseUrl: URL): { text: string; url: string }[] {
  const links: { text: string; url: string }[] = []
  const seen = new Set<string>()
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(match[1] ?? '')
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? ''
    if (href.trim() === '' || /^(?:javascript|mailto|data):/iu.test(href.trim())) continue
    try {
      const url = new URL(decodeEntities(href.trim()), baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      if (seen.has(url.href)) continue
      seen.add(url.href)
      const text = decodeEntities((match[2] ?? '').replace(/<[^>]*>/gu, ' ')).replace(/\s+/gu, ' ').trim().slice(0, 120)
      links.push({ text, url: url.href })
      if (links.length >= 20) break
    } catch { /* skip malformed href */ }
  }
  return links
}

function extractFeedItems(xml: string): { title: string; link: string; description: string }[] {
  const items: { title: string; link: string; description: string }[] = []
  for (const match of xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/giu)) {
    const block = match[1] ?? ''
    const field = (tag: string): string => {
      const found = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'iu').exec(block)
      return decodeEntities((found?.[1] ?? '').replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/u, '$1')).replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim()
    }
    const title = field('title').slice(0, 200)
    const link = field('link').slice(0, 500)
    const description = clip(field('description') || field('summary'), 300)
    if (title !== '' || link !== '') items.push({ title, link, description })
    if (items.length >= 15) break
  }
  return items
}

interface WebFetchPayload {
  ok: true
  status: number
  url: string
  content_type: string
  text: string
  original_chars: number
  truncated: boolean
  title?: string
  links?: { text: string; url: string }[]
  items?: { title: string; link: string; description: string }[]
  json?: unknown
  original_url?: string
  retrieval?: string
  [key: string]: unknown
}

function fitWebFetch(payload: WebFetchPayload): string {
  let encoded = JSON.stringify(payload)
  if (encoded.length <= MAX_FETCH_CHARS) return encoded
  payload.truncated = true
  const excess = encoded.length - MAX_FETCH_CHARS + 200
  payload.text = payload.text.slice(0, Math.max(0, payload.text.length - excess))
  encoded = JSON.stringify(payload)
  if (encoded.length <= MAX_FETCH_CHARS) return encoded
  for (const key of ['json', 'items', 'links'] as const) {
    if (key in payload) {
      delete payload[key]
      encoded = JSON.stringify(payload)
      if (encoded.length <= MAX_FETCH_CHARS) return encoded
    }
  }
  payload.text = payload.text.slice(0, Math.max(0, payload.text.length - (encoded.length - MAX_FETCH_CHARS + 50)))
  return JSON.stringify(payload)
}

function recordHostFailure(ctx: ToolContext, host: string): number {
  const next = (ctx.hostFailures.get(host) ?? 0) + 1
  ctx.hostFailures.set(host, next)
  return next
}

function isBlockedForCircuit(result: DirectFetchResult): boolean {
  if (result.ok || !result.blocked) return false
  return ['HTTP_403', 'HTTP_412', 'HTTP_429', 'CAPTCHA_PAGE', 'LOGIN_WALL', 'TLS_CERT_FAILED', 'EMPTY_CONTENT'].includes(result.code)
}

function resetHostFailure(ctx: ToolContext, host: string): void {
  ctx.hostFailures.set(host, 0)
}

async function fetchRecipe(ctx: ToolContext, recipe: SourceRecipe, originalUrl: URL, timeoutMs: number, signal?: AbortSignal): Promise<ToolExecution | undefined> {
  let apiUrl: URL
  try {
    apiUrl = new URL(expandRecipeApi(recipe.api, originalUrl, recipe.urlPattern))
    if (apiUrl.protocol !== 'http:' && apiUrl.protocol !== 'https:') return undefined
  } catch { return undefined }
  let response
  try {
    response = await ctx.http.request(apiUrl.href, {
      headers: { accept: 'application/json,text/plain,application/xml,*/*;q=0.1', ...(recipe.headers ?? {}) },
      maxRedirections: 2,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch { return undefined }
  const contentType = headerValue(response.headers, 'content-type').split(';', 1)[0]!.trim().toLowerCase() || 'application/json'
  const raw = response.body.toString('utf8')
  let payloadValue: unknown = raw
  try { payloadValue = JSON.parse(raw) } catch { /* recipe response may be plain text */ }
  const text = recipe.fields !== undefined ? extractRecipeText(payloadValue, recipe) : typeof payloadValue === 'string' ? payloadValue.trim() : JSON.stringify(payloadValue)
  if (text.trim() === '') return undefined
  return {
    content: fitWebFetch({
      ok: true,
      status: response.status,
      url: apiUrl.href,
      original_url: originalUrl.href,
      content_type: contentType,
      retrieval: `recipe:${recipe.id}`,
      text,
      original_chars: text.length,
      truncated: false,
    }),
  }
}

function looksLikeLoginWall(title: string, html: string): boolean {
  const probe = `${title} ${html.slice(0, 12_000)}`
  return /(visitor system|访客系统|请登录|登录后(?:查看|继续)|sign in to continue|log in to continue|login required)/iu.test(probe)
}

function looksLikeBlockPage(title: string, text: string): boolean {
  const probe = `${title} ${text.slice(0, 8_000)}`
  return /(captcha|verify you are human|are you a robot|access denied|安全验证|请输入验证码|输入验证码|人机验证|滑动验证|访问异常页面)/iu.test(probe)
}

type DirectFetchResult =
  | { ok: true; payload: WebFetchPayload }
  | { ok: false; code: string; message: string; blocked: boolean }

async function tryFetchDirect(ctx: ToolContext, url: URL, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<DirectFetchResult> {
  let response
  try {
    response = await ctx.http.request(url.href, { headers, maxRedirections: 4, timeoutMs, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.code === 'HTTP_TIMEOUT' || error.code === 'HTTP_ABORTED') {
        return { ok: false, code: 'HTTP_TIMEOUT', message: `target request timed out or hit the tool time budget after ${timeoutMs}ms`, blocked: false }
      }
      if (error.status === 403 || error.status === 412 || error.status === 429) {
        return { ok: false, code: `HTTP_${error.status}`, message: `target refused automated access (HTTP ${error.status}); stop retrying this domain and its mirrors, use another source or answer now`, blocked: true }
      }
      if (error.code === 'HTTP_TRANSPORT_ERROR' && /certificate|self[- ]signed|unable to verify|err_tls|cert_/iu.test(error.message)) {
        return { ok: false, code: 'TLS_CERT_FAILED', message: 'HTTPS certificate verification failed; stop retrying this target and switch source', blocked: true }
      }
      return { ok: false, code: error.code.startsWith('HTTP_') ? error.code : 'FETCH_FAILED', message: error.message, blocked: false }
    }
    return { ok: false, code: 'FETCH_FAILED', message: 'web request failed', blocked: false }
  }
  const contentType = headerValue(response.headers, 'content-type').split(';', 1)[0]!.trim().toLowerCase()
  const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml'
  const isJson = contentType === 'application/json' || contentType === 'text/json'
  const isXml = ['application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml'].includes(contentType)
  const isText = ['text/plain', 'text/csv', 'application/csv', 'text/markdown'].includes(contentType)
  if (!isHtml && !isJson && !isXml && !isText) {
    return { ok: false, code: 'UNSUPPORTED_CONTENT_TYPE', message: `unsupported content-type: ${contentType || 'missing'}`, blocked: false }
  }
  const raw = response.body.toString('utf8')
  const base: Omit<WebFetchPayload, 'ok' | 'status' | 'url' | 'content_type' | 'text' | 'original_chars' | 'truncated'> = {}
  let extracted = ''
  if (isHtml) {
    const title = extractTitle(raw)
    if (looksLikeLoginWall(title, raw)) {
      return { ok: false, code: 'LOGIN_WALL', message: 'target returned a login or visitor-verification page instead of the requested content; stop retrying this platform and use another source', blocked: true }
    }
    extracted = readableHtml(raw)
    if (looksLikeBlockPage(title, extracted)) {
      return { ok: false, code: 'CAPTCHA_PAGE', message: 'target returned a verification or access-denied page', blocked: true }
    }
    if (title !== '') base.title = title
    const links = extractLinks(raw, url)
    if (links.length > 0) base.links = links
  } else if (isJson) {
    try {
      const parsed: unknown = JSON.parse(raw)
      const serialized = JSON.stringify(parsed)
      if (serialized.length <= 3000) base.json = parsed
      extracted = serialized
    } catch { extracted = raw.trim() }
  } else if (isXml) {
    extracted = readableXml(raw)
    const items = extractFeedItems(raw)
    if (items.length > 0) base.items = items
  } else {
    extracted = raw.trim()
  }
  if (extracted.trim() === '') {
    return { ok: false, code: 'EMPTY_CONTENT', message: 'target returned no readable text (likely a JavaScript or login-only page); treat this URL as unavailable and use another source', blocked: true }
  }
  const originalChars = extracted.length
  const text = extracted.slice(0, MAX_FETCH_CHARS - 100)
  return {
    ok: true,
    payload: {
      ok: true,
      status: response.status,
      url: url.href,
      content_type: contentType,
      retrieval: 'direct',
      text,
      original_chars: originalChars,
      truncated: originalChars > text.length,
      ...base,
    },
  }
}

function retryableFetchFailure(result: DirectFetchResult): boolean {
  if (result.ok || result.blocked) return false
  if (result.code === 'UNSUPPORTED_CONTENT_TYPE') return false
  return result.code === 'FETCH_FAILED' || result.code === 'HTTP_TRANSPORT_ERROR' || result.code === 'HTTP_408' || /^HTTP_5\d\d$/u.test(result.code)
}

async function fetchDirectWithRetry(ctx: ToolContext, url: URL, headers: Record<string, string>): Promise<DirectFetchResult> {
  let last: DirectFetchResult | undefined
  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt += 1) {
    const remaining = remainingToolMs(ctx)
    if (remaining < MIN_FETCH_TIME_MS) {
      return last ?? { ok: false, code: 'TOOL_DEADLINE_EXCEEDED', message: 'tool time budget is exhausted; answer from existing evidence instead of fetching more', blocked: true }
    }
    const timeoutMs = Math.min(FETCH_REQUEST_TIMEOUT_MS, remaining)
    last = await tryFetchDirect(ctx, url, headers, timeoutMs)
    if (last.ok || !retryableFetchFailure(last)) return last
    if (attempt < FETCH_MAX_RETRIES) {
      const backoff = FETCH_RETRY_BACKOFF_MS[attempt] ?? FETCH_RETRY_BACKOFF_MS[0] ?? 300
      if (remainingToolMs(ctx) - backoff < MIN_FETCH_TIME_MS) return last
      await delay(backoff)
    }
  }
  return last!
}

function mobileVariant(url: URL): URL | undefined {
  if (!url.hostname.toLowerCase().startsWith('www.')) return undefined
  try {
    const alternate = new URL(url.href)
    alternate.hostname = `m.${url.hostname.slice(4)}`
    return alternate
  } catch { return undefined }
}

async function fetchCacheSnapshot(ctx: ToolContext, url: URL, signal?: AbortSignal): Promise<DirectFetchResult | undefined> {
  try {
    const remaining = remainingToolMs(ctx)
    if (remaining < MIN_FETCH_TIME_MS) return { ok: false, code: 'TOOL_DEADLINE_EXCEEDED', message: 'tool time budget is exhausted before cache lookup', blocked: true }
    const lookup = new URL('https://archive.org/wayback/available')
    lookup.searchParams.set('url', url.href)
    const response = await ctx.http.request(lookup.href, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      maxRedirections: 2,
      timeoutMs: Math.min(FETCH_REQUEST_TIMEOUT_MS, remaining),
      ...(signal === undefined ? {} : { signal }),
    })
    const parsed: unknown = JSON.parse(response.body.toString('utf8'))
    if (!isObject(parsed) || !isObject(parsed.archived_snapshots) || !isObject(parsed.archived_snapshots.closest)) return undefined
    const snapshot = parsed.archived_snapshots.closest
    if (typeof snapshot.url !== 'string' || snapshot.url === '') return undefined
    const snapshotUrl = new URL(snapshot.url)
    if (snapshotUrl.protocol !== 'http:' && snapshotUrl.protocol !== 'https:') return undefined
    const snapshotRemaining = remainingToolMs(ctx)
    if (snapshotRemaining < MIN_FETCH_TIME_MS) return { ok: false, code: 'TOOL_DEADLINE_EXCEEDED', message: 'tool time budget is exhausted before cache fetch', blocked: true }
    const result = await tryFetchDirect(ctx, snapshotUrl, { accept: 'text/html,application/xhtml+xml,application/json,application/xml,text/xml,text/plain,text/csv;q=0.9,*/*;q=0.1' }, Math.min(FETCH_REQUEST_TIMEOUT_MS, snapshotRemaining), signal)
    if (result.ok) return { ok: true, payload: { ...result.payload, original_url: url.href, retrieval: 'cache' } }
    return result
  } catch { return undefined }
}

async function tryRecipeCandidate(ctx: ToolContext, recipe: SourceRecipe, url: URL, signal?: AbortSignal): Promise<DirectFetchResult> {
  const remaining = remainingToolMs(ctx)
  if (remaining < MIN_FETCH_TIME_MS) return { ok: false, code: 'TOOL_DEADLINE_EXCEEDED', message: 'tool time budget is exhausted before recipe fetch', blocked: true }
  const viaRecipe = await fetchRecipe(ctx, recipe, url, Math.min(FETCH_REQUEST_TIMEOUT_MS, remaining), signal)
  if (viaRecipe === undefined) return { ok: false, code: 'RECIPE_FAILED', message: `recipe ${recipe.id} request failed`, blocked: true }
  try {
    const parsed: unknown = JSON.parse(viaRecipe.content)
    if (isObject(parsed) && parsed.ok === true) {
      return { ok: true, payload: { ...(parsed as unknown as WebFetchPayload), retrieval: typeof parsed.retrieval === 'string' ? parsed.retrieval : `recipe:${recipe.id}` } }
    }
    const code = isObject(parsed) && isObject(parsed.error) && typeof parsed.error.code === 'string' ? parsed.error.code : 'RECIPE_FAILED'
    const message = isObject(parsed) && isObject(parsed.error) && typeof parsed.error.message === 'string' ? parsed.error.message : `recipe ${recipe.id} returned no usable content`
    return { ok: false, code, message, blocked: true }
  } catch { return { ok: false, code: 'RECIPE_FAILED', message: `recipe ${recipe.id} returned invalid JSON`, blocked: true } }
}

async function firstFetchSuccess(
  candidates: { label: string; run: (signal: AbortSignal) => Promise<DirectFetchResult> }[],
  attempts: string[],
  deadlineAt?: number,
): Promise<{ label: string; payload: WebFetchPayload } | undefined> {
  if (candidates.length === 0) return undefined
  const remaining = deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - Date.now()
  if (remaining < MIN_FETCH_TIME_MS) { attempts.push('fallback:TOOL_DEADLINE_EXCEEDED'); return undefined }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadlinePromise = new Promise<undefined>(resolve => {
    if (!Number.isFinite(remaining)) return
    timer = setTimeout(() => { controller.abort(); resolve(undefined) }, remaining)
  })
  const race = new Promise<{ label: string; payload: WebFetchPayload } | undefined>(resolve => {
    let pending = candidates.length
    let settled = false
    for (const candidate of candidates) {
      candidate.run(controller.signal).then(result => {
        if (settled) return
        if (result.ok) { settled = true; resolve({ label: candidate.label, payload: result.payload }); return }
        attempts.push(`${candidate.label}:${result.code}`)
        pending -= 1
        if (pending === 0) { settled = true; resolve(undefined) }
      }).catch(error => {
        if (settled) return
        attempts.push(`${candidate.label}:${error instanceof Error ? error.name : 'FAILED'}`)
        pending -= 1
        if (pending === 0) { settled = true; resolve(undefined) }
      })
    }
  })
  const winner = await Promise.race([race, deadlinePromise])
  if (timer !== undefined) clearTimeout(timer)
  if (winner === undefined) {
    controller.abort()
    attempts.push('fallback:DEADLINE')
  }
  return winner
}

async function webFetch(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolExecution> {
  const rawUrl = str(args.url, 'url', 4000).trim()
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new ToolError('INVALID_URL', 'url must be an absolute http(s) URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('INVALID_URL', 'url must use http or https')
  if (ctx.fetchedUrls.get(url.href) === true) {
    return errorJson('DUPLICATE_FETCH', `URL ${clip(rawUrl, 200)} was already fetched successfully in this task; reuse the earlier result or fetch a different URL instead of repeating it`)
  }
  if (remainingToolMs(ctx) < MIN_FETCH_TIME_MS) {
    return errorJson('TOOL_DEADLINE_EXCEEDED', 'tool time budget is exhausted; answer from existing evidence instead of fetching more')
  }
  const host = url.hostname.toLowerCase()
  const priorFailures = ctx.hostFailures.get(host) ?? 0
  if (priorFailures >= HOST_FAILURE_THRESHOLD) {
    return errorJson('HOST_CIRCUIT_OPEN', `host ${host} already failed ${priorFailures} consecutive times; skip this host and use another source or answer now`)
  }
  const recipeName = args.recipe === undefined ? undefined : str(args.recipe, 'recipe', 100).trim()
  let recipe: SourceRecipe | undefined
  if (recipeName !== undefined && recipeName !== '') {
    recipe = matchRecipe(url, ctx.recipes, recipeName)
    if (recipe === undefined) return errorJson('UNKNOWN_RECIPE', `no configured recipe named "${recipeName}"`)
  } else {
    recipe = matchRecipe(url, ctx.recipes)
  }
  const headers: Record<string, string> = { accept: args.accept === undefined ? 'text/html,application/xhtml+xml,application/json,application/xml,text/xml,text/plain,text/csv;q=0.9,*/*;q=0.1' : str(args.accept, 'accept', 500) }
  if (args.user_agent !== undefined) headers['user-agent'] = str(args.user_agent, 'user_agent', 500)
  if (args.referer !== undefined) headers.referer = str(args.referer, 'referer', 2000)
  for (const [key, value] of Object.entries(headers)) if (/[\r\n\u0000]/u.test(value)) throw new ToolError('INVALID_HEADER', `${key} contains a forbidden control character`)
  const attempts: string[] = []
  const direct = await fetchDirectWithRetry(ctx, url, headers)
  if (direct.ok) {
    resetHostFailure(ctx, host)
    ctx.fetchedUrls.set(url.href, true)
    return { content: fitWebFetch({ ...direct.payload, requested_url: rawUrl, retrieval: 'direct' }) }
  }
  attempts.push(`direct:${direct.code}`)
  if (direct.code === 'TOOL_DEADLINE_EXCEEDED') {
    return errorJson('TOOL_DEADLINE_EXCEEDED', direct.message)
  }
  const candidates: { label: string; run: (signal: AbortSignal) => Promise<DirectFetchResult> }[] = []
  if (recipe !== undefined) candidates.push({ label: `recipe:${recipe.id}`, run: signal => tryRecipeCandidate(ctx, recipe, url, signal) })
  if (direct.blocked) {
    const mobile = mobileVariant(url)
    if (mobile !== undefined) {
      candidates.push({
        label: 'mobile',
        run: async signal => {
          const remaining = remainingToolMs(ctx)
          if (remaining < MIN_FETCH_TIME_MS) return { ok: false, code: 'TOOL_DEADLINE_EXCEEDED', message: 'tool time budget is exhausted before mobile fetch', blocked: true }
          const result = await tryFetchDirect(ctx, mobile, headers, Math.min(FETCH_REQUEST_TIMEOUT_MS, remaining), signal)
          return result.ok ? { ok: true, payload: { ...result.payload, original_url: url.href, retrieval: 'mobile' } } : result
        },
      })
    }
    candidates.push({
      label: 'cache',
      run: async signal => (await fetchCacheSnapshot(ctx, url, signal)) ?? { ok: false, code: 'CACHE_UNAVAILABLE', message: 'no cached snapshot', blocked: true },
    })
  }
  const winner = await firstFetchSuccess(candidates, attempts, ctx.deadlineAt)
  if (winner !== undefined) {
    resetHostFailure(ctx, host)
    ctx.fetchedUrls.set(url.href, true)
    if (typeof winner.payload.url === 'string' && winner.payload.url !== '') ctx.fetchedUrls.set(winner.payload.url, true)
    const retrieval = winner.label === 'mobile' ? 'mobile' : winner.label === 'cache' ? 'cache' : winner.payload.retrieval ?? winner.label
    return { content: fitWebFetch({ ...winner.payload, requested_url: rawUrl, retrieval, ...(winner.label === 'mobile' || winner.label === 'cache' ? { original_url: url.href } : {}) }) }
  }
  if (remainingToolMs(ctx) < MIN_FETCH_TIME_MS) {
    const code = direct.code === 'HTTP_TIMEOUT' ? 'HTTP_TIMEOUT' : 'TOOL_DEADLINE_EXCEEDED'
    return errorJson(code, `${direct.message}${attempts.length > 1 ? ` (fallback attempts: ${attempts.join(', ')})` : ''}`)
  }
  if (ctx.fetchedUrls.get(url.href) !== true) ctx.fetchedUrls.set(url.href, false)
  if (isBlockedForCircuit(direct)) recordHostFailure(ctx, host)
  return errorJson(direct.code, `${direct.message}${attempts.length > 1 ? ` (fallback attempts: ${attempts.join(', ')})` : ''}`)
}

async function tavilySearchTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolExecution> {
  const query = str(args.query, 'query', 512).trim()
  if (query === '') throw new ToolError('INVALID_ARGUMENTS', 'query must not be empty')
  const client = ctx.tavily
  if (client === undefined) return errorJsonWithQuery('TAVILY_NOT_CONFIGURED', 'Tavily is not configured; set TAVILY_API_KEY or use web_search', query)
  const maxResults = integer(args.max_results, 'max_results', TAVILY_DEFAULT_RESULTS, 1, TAVILY_MAX_RESULTS)
  const searchDepth = enumValue(args.search_depth, 'search_depth', ['basic', 'advanced'] as const, 'basic')
  const topic = enumValue(args.topic, 'topic', ['general', 'news', 'finance'] as const, 'general')
  const days = args.days === undefined ? undefined : integer(args.days, 'days', 30, 1, 365)
  if (args.include_answer !== undefined && typeof args.include_answer !== 'boolean') throw new ToolError('INVALID_ARGUMENTS', 'include_answer must be a boolean')
  const remaining = remainingToolMs(ctx)
  if (remaining < MIN_FETCH_TIME_MS) return errorJsonWithQuery('TOOL_DEADLINE_EXCEEDED', 'tool time budget is exhausted; answer from existing evidence instead of searching more', query)
  try {
    const response = await client.search(query, {
      maxResults,
      searchDepth,
      topic,
      ...(days === undefined ? {} : { days }),
      includeAnswer: args.include_answer === true,
    }, Math.min(client.timeoutMs, remaining))
    const sources = response.results.map(source => ({
      query,
      engine: 'tavily',
      title: clip(source.title, 150),
      url: clip(source.url, 400),
      snippet: clip(source.snippet?.trim() || `搜索结果：${source.title}`, 180),
      ...(source.date === undefined ? {} : { date: source.date }),
    }))
    let payload: Record<string, unknown> = {
      ok: true,
      provider: 'tavily',
      query,
      ...(response.answer === undefined ? {} : { answer: response.answer }),
      truncated: false,
      result_count: sources.length,
      sources,
      ...(response.responseTime === undefined ? {} : { response_time: response.responseTime }),
    }
    let encoded = JSON.stringify(payload)
    while (encoded.length > MAX_TOOL_RESULT_CHARS && sources.length > 1) {
      sources.pop()
      payload = { ...payload, truncated: true, result_count: sources.length, sources }
      encoded = JSON.stringify(payload)
    }
    return { content: encoded }
  } catch (error) {
    if (error instanceof TavilyError) return errorJsonWithQuery(error.code, error.message, query)
    return errorJsonWithQuery('TAVILY_REQUEST_FAILED', error instanceof Error ? error.message : 'Tavily search failed', query)
  }
}

function tavilyUrls(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError('INVALID_ARGUMENTS', 'urls must be a non-empty array of absolute http(s) URLs')
  if (value.length > TAVILY_MAX_EXTRACT_URLS) throw new ToolError('INVALID_ARGUMENTS', `urls must contain at most ${TAVILY_MAX_EXTRACT_URLS} URLs`)
  const urls: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const raw = str(value[index], `urls[${index}]`, 4000).trim()
    let parsed: URL
    try { parsed = new URL(raw) } catch { throw new ToolError('INVALID_ARGUMENTS', `urls[${index}] must be an absolute http(s) URL`) }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ToolError('INVALID_ARGUMENTS', `urls[${index}] must use http or https`)
    if (!urls.includes(parsed.href)) urls.push(parsed.href)
  }
  return urls
}

async function tavilyExtractTool(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolExecution> {
  const urls = tavilyUrls(args.urls)
  const client = ctx.tavily
  if (client === undefined) return errorJson('TAVILY_NOT_CONFIGURED', 'Tavily is not configured; set TAVILY_API_KEY or use web_fetch')
  const extractDepth = enumValue(args.extract_depth, 'extract_depth', ['basic', 'advanced'] as const, 'basic')
  const remaining = remainingToolMs(ctx)
  if (remaining < MIN_FETCH_TIME_MS) return errorJson('TOOL_DEADLINE_EXCEEDED', 'tool time budget is exhausted; answer from existing evidence instead of extracting more')
  try {
    const response = await client.extract(urls, { extractDepth }, Math.min(client.timeoutMs, remaining))
    const perUrl = Math.max(600, Math.floor((MAX_TOOL_RESULT_CHARS - 1400) / Math.max(1, response.results.length)))
    const results = response.results.map(item => {
      const clipped = item.content.length > perUrl
      return {
        url: item.url,
        content: item.content.slice(0, perUrl),
        truncated: item.truncated || clipped,
        ...(item.encodingWarning === undefined ? {} : { encoding_warning: item.encodingWarning }),
      }
    })
    const kept = [...results]
    const dropped: string[] = []
    let payload: Record<string, unknown> = {
      ok: true,
      provider: 'tavily',
      results: kept,
      ...(response.failed.length === 0 ? {} : { failed_results: response.failed }),
      ...(response.responseTime === undefined ? {} : { response_time: response.responseTime }),
    }
    let encoded = JSON.stringify(payload)
    while (encoded.length > MAX_TOOL_RESULT_CHARS && kept.length > 1) {
      const removed = kept.pop()
      if (removed !== undefined) dropped.push(removed.url)
      payload = { ...payload, truncated: true, results: kept, ...(dropped.length === 0 ? {} : { dropped_urls: dropped }) }
      encoded = JSON.stringify(payload)
    }
    if (encoded.length > MAX_TOOL_RESULT_CHARS && kept.length === 1) {
      const only = kept[0]!
      const excess = encoded.length - MAX_TOOL_RESULT_CHARS + 120
      if (only.content.length > excess) {
        only.content = only.content.slice(0, only.content.length - excess)
        only.truncated = true
      }
      payload = { ...payload, truncated: true, results: kept }
      encoded = JSON.stringify(payload)
    }
    return { content: encoded }
  } catch (error) {
    if (error instanceof TavilyError) return errorJson(error.code, error.message)
    return errorJson('TAVILY_REQUEST_FAILED', error instanceof Error ? error.message : 'Tavily extract failed')
  }
}

function readTool(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const full = allowedInputPath(ctx, args.file_path)
  if (!existsSync(full) || !lstatSync(full).isFile()) throw new ToolError('FILE_NOT_FOUND', 'file does not exist or is not a regular file')
  const stat = statSync(full)
  if (stat.size > 2 * 1024 * 1024) throw new ToolError('FILE_TOO_LARGE', 'text file exceeds 2 MiB')
  const text = decodedUtf8(readFileSync(full))
  if (text === undefined) throw new ToolError('BINARY_FILE', 'file is not valid UTF-8 text; use read_image for supported images')
  const offset = integer(args.offset, 'offset', 1, 1, 1_000_000)
  const limit = integer(args.limit, 'limit', 300, 1, 500)
  const lines = text.split(/\r?\n/u)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  const selected = lines.slice(offset - 1, offset - 1 + limit)
  const numbered: string[] = []
  let chars = 0
  let lastLine = offset - 1
  for (let index = 0; index < selected.length; index += 1) {
    const line = `${offset + index}\t${selected[index]}\n`
    if (chars + line.length > MAX_READ_CHARS) break
    numbered.push(line)
    chars += line.length
    lastLine = offset + index
  }
  return { content: JSON.stringify({ ok: true, path: full, start_line: offset, end_line: lastLine, total_lines: lines.length, truncated_by_chars: lastLine < offset + selected.length - 1, content: numbered.join('') }) }
}

function readImage(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const full = allowedInputPath(ctx, args.file_path)
  if (!existsSync(full) || !lstatSync(full).isFile()) throw new ToolError('FILE_NOT_FOUND', 'image file does not exist or is not a regular file')
  const bytes = readFileSync(full)
  if (bytes.byteLength === 0 || bytes.byteLength > 12 * 1024 * 1024) throw new ToolError('IMAGE_TOO_LARGE', 'image must be between 1 byte and 12 MiB')
  let mime: string | undefined
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) mime = 'image/png'
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = 'image/jpeg'
  else if (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a') mime = 'image/gif'
  else if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') mime = 'image/webp'
  if (mime === undefined) throw new ToolError('UNSUPPORTED_IMAGE', 'only PNG, JPEG, WebP and GIF images are supported')
  const label = basename(full)
  return {
    content: JSON.stringify({ ok: true, path: full, mime, bytes: bytes.byteLength, image: 'attached in the following message' }),
    images: [{ dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, label }],
  }
}

function globToRegExp(glob: string): RegExp {
  let pattern = glob.replaceAll('\\', '/')
  let output = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i += 1
        if (pattern[i + 1] === '/') { i += 1; output += '(?:.*/)?' } else output += '.*'
      } else output += '[^/]*'
    } else if (char === '?') output += '[^/]'
    else output += /[.+^${}()|[\]\\]/u.test(char) ? `\\${char}` : char
  }
  try { return new RegExp(`${output}$`, 'u') } catch { throw new ToolError('INVALID_PATTERN', 'invalid glob pattern') }
}

function walkFiles(root: string, maxFiles = 5000): string[] {
  const files: string[] = []
  const visit = (directory: string): void => {
    if (files.length >= maxFiles) return
    let entries
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= maxFiles) break
      if (entry.name === '.my-dsh' || entry.name === 'node_modules' || entry.name === '.git') continue
      const full = join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  visit(root)
  return files
}

function globTool(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const pattern = str(args.pattern, 'pattern', 500).replaceAll('\\', '/')
  if (pattern === '') throw new ToolError('INVALID_ARGUMENTS', 'pattern must not be empty')
  const base = args.path === undefined ? ctx.cwd : workspacePath(ctx, str(args.path, 'path', 2000))
  if (!existsSync(base) || !statSync(base).isDirectory()) throw new ToolError('DIRECTORY_NOT_FOUND', 'glob path is not a directory')
  const regex = globToRegExp(pattern)
  const matches: string[] = []
  for (const full of walkFiles(base)) {
    const local = relative(base, full).split(sep).join('/')
    if (!regex.test(local)) continue
    matches.push(relative(ctx.cwd, full).split(sep).join('/'))
    if (matches.length >= 200) break
  }
  matches.sort()
  return { content: JSON.stringify({ ok: true, pattern, count: matches.length, truncated: matches.length >= 200, paths: matches }) }
}

function grepTool(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const pattern = str(args.pattern, 'pattern', 500)
  const flags = args.flags === undefined ? 'i' : str(args.flags, 'flags', 4)
  if (!/^[im]*$/u.test(flags)) throw new ToolError('INVALID_PATTERN', 'flags may only contain i and m')
  let regex: RegExp
  try { regex = new RegExp(pattern, flags) } catch { throw new ToolError('INVALID_PATTERN', 'pattern is not a valid regular expression') }
  const maxResults = integer(args.max_results, 'max_results', 20, 1, 50)
  const base = args.path === undefined ? ctx.cwd : workspacePath(ctx, str(args.path, 'path', 2000))
  if (!existsSync(base)) throw new ToolError('FILE_NOT_FOUND', 'grep path does not exist')
  const stat = statSync(base)
  const files = stat.isDirectory() ? walkFiles(base) : stat.isFile() ? [base] : []
  const globFilter = args.glob === undefined ? undefined : globToRegExp(str(args.glob, 'glob', 500).replaceAll('\\', '/'))
  const matches: { path: string; line: number; text: string }[] = []
  let truncated = false
  for (const full of files) {
    if (matches.length >= maxResults) { truncated = true; break }
    if (globFilter !== undefined && !globFilter.test(basename(full))) continue
    try {
      if (statSync(full).size > 1024 * 1024) continue
      const text = decodedUtf8(readFileSync(full))
      if (text === undefined) continue
      const lines = text.split(/\r?\n/u)
      for (let index = 0; index < lines.length; index += 1) {
        regex.lastIndex = 0
        if (!regex.test(lines[index]!)) continue
        matches.push({ path: relative(ctx.cwd, full).split(sep).join('/'), line: index + 1, text: clip(lines[index]!.trim(), 220) })
        if (matches.length >= maxResults) { truncated = true; break }
      }
    } catch { /* unreadable files are skipped */ }
  }
  let payload = { ok: true, pattern, count: matches.length, truncated, matches }
  let encoded = JSON.stringify(payload)
  while (encoded.length > MAX_TOOL_RESULT_CHARS && matches.length > 1) {
    matches.pop()
    payload = { ...payload, count: matches.length, truncated: true, matches }
    encoded = JSON.stringify(payload)
  }
  return { content: encoded.length <= MAX_TOOL_RESULT_CHARS ? encoded : JSON.stringify({ ok: true, pattern, count: 0, truncated: true, matches: [] }) }
}

function writeFile(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const raw = str(args.path, 'path', 2000).trim()
  if (raw === '') throw new ToolError('INVALID_ARGUMENTS', 'path must not be empty')
  const content = str(args.content, 'content', 2 * 1024 * 1024)
  const full = workspacePath(ctx, raw)
  if (existsSync(full) && statSync(full).isDirectory()) throw new ToolError('PATH_IS_DIRECTORY', 'path is an existing directory')
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  const bytes = Buffer.byteLength(content, 'utf8')
  const rel = relative(ctx.cwd, full).split(sep).join('/')
  const extension = extname(full).toLowerCase()
  const kind = ['.json', '.jsonl', '.csv', '.tsv'].includes(extension) ? '数据文件' : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extension) ? '图像文件' : '文本文件'
  const summary = `由 write_file 生成的${kind} ${rel}，共 ${content.length} 个字符、${bytes} 字节。`
  ctx.outputs.set(rel, { path: rel, absolute: full, bytes, summary })
  return { content: JSON.stringify({ ok: true, path: rel, bytes, characters: content.length }) }
}

function todoWrite(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  if (!Array.isArray(args.todos) || args.todos.length > 50) throw new ToolError('INVALID_ARGUMENTS', 'todos must be an array of at most 50 items')
  ctx.todos = args.todos.map((raw, index) => {
    const item = obj(raw)
    const content = str(item.content, `todos[${index}].content`, 500).trim()
    if (content === '') throw new ToolError('INVALID_ARGUMENTS', 'todo content must not be empty')
    if (item.status !== 'pending' && item.status !== 'in_progress' && item.status !== 'completed') throw new ToolError('INVALID_ARGUMENTS', 'todo status must be pending, in_progress, or completed')
    return { content, status: item.status }
  })
  const counts = { pending: 0, in_progress: 0, completed: 0 }
  for (const todo of ctx.todos) counts[todo.status as keyof typeof counts] += 1
  return { content: JSON.stringify({ ok: true, count: ctx.todos.length, ...counts, todos: ctx.todos }) }
}

function loadSkill(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const name = str(args.name, 'name', 100).trim()
  const skill = getSkill(name)
  if (skill === undefined) return errorJson('UNKNOWN_SKILL', `unknown skill "${name}"; available: ${skillCatalog()}`)
  ctx.loadedSkills.add(skill.id)
  for (const group of skill.groups) ctx.loadedGroups.add(group)
  return { content: JSON.stringify({ ok: true, skill: skill.id, groups: skill.groups, content: skill.content }) }
}

function jsExec(ctx: ToolContext, args: Record<string, unknown>): ToolExecution {
  const code = str(args.code, 'code', 32_768)
  const requestedTimeoutMs = args.timeout_ms === undefined ? JS_EXEC_TIMEOUT_MS : integer(args.timeout_ms, 'timeout_ms', JS_EXEC_TIMEOUT_MS, 50, 5_000)
  const remaining = remainingToolMs(ctx)
  if (remaining < 50) return errorJson('TOOL_DEADLINE_EXCEEDED', 'tool time budget is exhausted; answer from existing evidence')
  const timeoutMs = Math.max(50, Math.min(requestedTimeoutMs, remaining))
  const result = runJs(code, { timeoutMs })
  if (!result.ok) return errorJson(result.error?.code ?? 'JS_EXEC_ERROR', result.error?.message ?? 'javascript execution failed')
  return { content: JSON.stringify({ ok: true, value: result.value, logs: result.logs ?? [], ...(result.truncated === true ? { truncated: true } : {}) }) }
}

/** Execute one tool call and always return a JSON string bounded for the model context. */
export async function executeTool(ctx: ToolContext, name: string, rawArgs: unknown): Promise<ToolExecution> {
  try {
    const args = obj(rawArgs)
    switch (name) {
      case 'load_skill':
        return loadSkill(ctx, args)
      case 'web_search': {
        const query = str(args.query, 'query', 512).trim()
        if (query === '') throw new ToolError('INVALID_ARGUMENTS', 'query must not be empty')
        if (remainingToolMs(ctx) < MIN_FETCH_TIME_MS) return errorJson('TOOL_DEADLINE_EXCEEDED', 'tool time budget is exhausted; answer from existing evidence instead of searching more')
        try {
          const result = await ctx.search.search(query, ctx.deadlineAt)
          const sources = result.sources.map(source => ({
            query,
            engine: result.engine,
            title: clip(source.title, 150),
            url: clip(source.url, 400),
            snippet: clip(source.snippet?.trim() || `搜索结果：${source.title}`, 180),
            ...(source.date === undefined ? {} : { date: source.date }),
          }))
          let payload = { ok: true, query, engine: result.engine, truncated: result.truncated, new_sources: result.newSources, no_new_info_streak: result.noNewInfoStreak, sources }
          let encoded = JSON.stringify(payload)
          while (encoded.length > MAX_TOOL_RESULT_CHARS && sources.length > 1) {
            sources.pop()
            payload = { ...payload, truncated: true, sources }
            encoded = JSON.stringify(payload)
          }
          return { content: encoded }
        } catch (error) {
          if (error instanceof SearchError) return errorJsonWithQuery(error.code, error.message, query)
          return errorJsonWithQuery('SEARCH_FAILED', error instanceof Error ? error.message : 'search failed', query)
        }
      }
      case 'web_fetch':
        return await webFetch(ctx, args)
      case 'tavily_search':
        return await tavilySearchTool(ctx, args)
      case 'tavily_extract':
        return await tavilyExtractTool(ctx, args)
      case 'js_exec':
        return jsExec(ctx, args)
      case 'decode': {
        try {
          const result = decodeLocal(args.operation, args.input, args.shift)
          return { content: JSON.stringify({ ok: true, operation: args.operation, result, cipher_checklist: CIPHER_CHECKLIST, next_step: 'If the result is unreadable or the cipher is not covered, write a js_exec script that enumerates the matching families from cipher_checklist and scores readable/flag-like candidates.' }) }
        } catch (error) {
          if (error instanceof DecodeError) return { content: JSON.stringify({ ok: false, error: { code: error.code, message: error.message.slice(0, 500) }, cipher_checklist: CIPHER_CHECKLIST, next_step: 'Use js_exec with the checklist to brute-force the cipher family.' }) }
          throw error
        }
      }
      case 'decrypt': {
        try {
          if (args.method !== 'xor') {
            return { content: JSON.stringify({ ok: false, error: { code: 'UNSUPPORTED_OPERATION', message: 'only repeating-key XOR is supported directly; use js_exec for other ciphers' }, cipher_checklist: CIPHER_CHECKLIST, next_step: 'Use js_exec with the checklist to brute-force the cipher family.' }) }
          }
          const result = decryptXor(args.input, args.key, args.encoding)
          return { content: JSON.stringify({ ok: true, method: 'xor', ...result, cipher_checklist: CIPHER_CHECKLIST, next_step: 'If the result is unreadable or the cipher is unknown, write a js_exec script using cipher_checklist and score candidates.' }) }
        } catch (error) {
          if (error instanceof DecodeError) return { content: JSON.stringify({ ok: false, error: { code: error.code, message: error.message.slice(0, 500) }, cipher_checklist: CIPHER_CHECKLIST, next_step: 'Use js_exec with the checklist to brute-force the cipher family.' }) }
          throw error
        }
      }
      case 'read': return readTool(ctx, args)
      case 'read_image': return readImage(ctx, args)
      case 'glob': return globTool(ctx, args)
      case 'grep': return grepTool(ctx, args)
      case 'write_file': return writeFile(ctx, args)
      case 'todo_write': return todoWrite(ctx, args)
      default:
        return errorJson('UNKNOWN_TOOL', `tool ${name} is not available`)
    }
  } catch (error) {
    if (error instanceof ToolError) return errorJson(error.code, error.message)
    return errorJson('TOOL_ERROR', error instanceof Error ? error.message : 'tool execution failed')
  }
}
