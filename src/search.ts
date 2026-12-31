/** Public web search returning bounded titles, URLs, and snippets from multiple generic engines. */
import { HttpError, HttpClient, headerValue } from './http.ts'
import { MAX_CONSECUTIVE_SEARCH_FAILURES, MAX_SEARCH_NO_NEW_INFO, MAX_SEARCH_RESULTS, MAX_SYNONYM_REWRITES, MIN_FETCH_TIME_MS, QUERY_SIMILARITY_THRESHOLD, SEARCH_REQUEST_TIMEOUT_MS, SEARCH_TARGET_RESULTS } from './config.ts'

export interface SearchSource { title: string; url: string; snippet?: string; date?: string }
interface Engine { name: string; url(query: string): string; accept: string; parse(html: string): SearchSource[] }

export class SearchError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const ATTRIBUTE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const key = match[1]?.toLowerCase()
    const value = match[2] ?? match[3]
    if (key !== undefined && value !== undefined) result[key] = value
  }
  return result
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', thinsp: ' ', ensp: ' ', emsp: ' ', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', hellip: '…', ndash: '–', mdash: '—', copy: '©' }
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/giu, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (decimal !== undefined) return String.fromCodePoint(Number.parseInt(decimal, 10))
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16))
    return named[name?.toLowerCase() ?? ''] ?? whole
  })
}

export function htmlText(html: string): string {
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/gu, ' ').replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/giu, ' ').replace(/<[^>]*>/gu, ' ')).replace(/\s+/gu, ' ').trim()
}

function clean(value: string, max: number): string { return value.replace(/\s+/gu, ' ').trim().slice(0, max) }

/** Extract a compact date string from titles/snippets when the search page exposes one. */
export function extractDate(value: string): string | undefined {
  const patterns = [
    /\b(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})\b/u,
    /(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)/u,
    /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2})\b/iu,
    /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2})\b/iu,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(value)
    if (match?.[1] !== undefined) return match[1].replace(/\s+/gu, ' ').trim().slice(0, 40)
  }
  return undefined
}

function httpUrl(value: string): string | undefined {
  try {
    const decoded = decodeEntities(value).trim()
    const parsed = new URL(decoded.startsWith('//') ? `https:${decoded}` : decoded)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined
  } catch { return undefined }
}

export function parseBaidu(html: string): SearchSource[] {
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  const headings = [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)]
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]!
    const anchor = /<a\b([^>]*)>([\s\S]*?)<\/a>/iu.exec(heading[1] ?? '')
    if (anchor === null) continue
    const url = httpUrl(attributes(anchor[1] ?? '').href ?? '')
    const title = clean(htmlText(anchor[2] ?? ''), 220)
    if (url === undefined || title === '' || seen.has(url) || url.includes('image.baidu.com') || /百度图片$/u.test(title)) continue
    const next = headings[index + 1]?.index ?? html.length
    const tail = html.slice((heading.index ?? 0) + heading[0].length, Math.min(next, (heading.index ?? 0) + 6000))
    const abstract = /data-module\s*=\s*["']abstract["'][^>]*>([\s\S]{0,2500}?)<\/(?:span|div)>/iu.exec(tail)
    const snippet = abstract === null ? undefined : clean(htmlText(abstract[1] ?? ''), 320)
    seen.add(url)
    sources.push({ title, url, ...(snippet === undefined || snippet === '' ? {} : { snippet }) })
  }
  return sources
}

export function parseBing(html: string): SearchSource[] {
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  for (const block of html.split(/<li\b[^>]*class\s*=\s*"[^"]*\bb_algo\b[^"]*"[^>]*>/iu).slice(1)) {
    const heading = /<h2\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/iu.exec(block)
    if (heading === null) continue
    const url = httpUrl(attributes(heading[1] ?? '').href ?? '')
    const title = clean(htmlText(heading[2] ?? ''), 220)
    if (url === undefined || title === '' || seen.has(url)) continue
    const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/iu.exec(block)
    const snippet = paragraph === null ? undefined : clean(htmlText(paragraph[1] ?? ''), 320)
    seen.add(url)
    sources.push({ title, url, ...(snippet === undefined || snippet === '' ? {} : { snippet }) })
  }
  return sources
}

export function parseDuckDuckGo(html: string): SearchSource[] {
  const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)]
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i]!
    const attrs = attributes(anchor[1] ?? '')
    if (!/\bresult__a\b/u.test(attrs.class ?? '')) continue
    let url = httpUrl(attrs.href ?? '')
    if (url === undefined) continue
    try {
      const parsed = new URL(url)
      if (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname.startsWith('/l/')) url = httpUrl(parsed.searchParams.get('uddg') ?? '') ?? url
    } catch { /* URL above was valid */ }
    if (url.includes('duckduckgo.com/y.js') || seen.has(url)) continue
    let nextOffset = html.length
    for (let j = i + 1; j < anchors.length; j += 1) {
      if (/\bresult__a\b/u.test(attributes(anchors[j]![1] ?? '').class ?? '')) { nextOffset = anchors[j]!.index ?? nextOffset; break }
    }
    const tail = html.slice((anchor.index ?? 0) + anchor[0].length, nextOffset)
    const open = /<([a-z][a-z0-9]*)\b[^>]*class\s*=\s*"[^"]*\bresult__snippet\b[^"]*"[^>]*>/iu.exec(tail)
    let snippet: string | undefined
    if (open !== null) {
      const after = tail.slice(open.index + open[0].length)
      const closing = new RegExp(`</${open[1]}\\s*>`, 'iu').exec(after)
      snippet = clean(htmlText(after.slice(0, closing?.index ?? after.length)), 320)
    }
    const title = clean(htmlText(anchor[2] ?? ''), 220)
    if (title === '') continue
    seen.add(url)
    sources.push({ title, url, ...(snippet === undefined || snippet === '' ? {} : { snippet }) })
  }
  return sources
}

/** Parse a server-rendered result list where each result is an `<li class="res-list">`. */
export function parseSo360(html: string): SearchSource[] {
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  const itemStart = /<li\b[^>]*class\s*=\s*["'][^"']*\bres-list\b[^"']*["'][^>]*>/giu
  const starts = [...html.matchAll(itemStart)]
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!
    const end = starts[index + 1]?.index ?? Math.min(html.length, (start.index ?? 0) + 20_000)
    const block = html.slice((start.index ?? 0) + start[0].length, end)
    const heading = /<h3\b[^>]*>([\s\S]*?)<\/h3>/iu.exec(block)
    const anchor = heading === null ? null : /<a\b([^>]*)>([\s\S]*?)<\/a>/iu.exec(heading[1] ?? '')
    if (anchor === null) continue
    const attrs = attributes(anchor[1] ?? '')
    const url = httpUrl(attrs['data-mdurl'] ?? attrs.href ?? '')
    const title = clean(htmlText(anchor[2] ?? ''), 220)
    if (url === undefined || title === '' || seen.has(url)) continue
    if (/^https?:\/\/image\.so\.com\//iu.test(url)) continue
    const summary = /data-result-summary[^>]*>([\s\S]*?)<\/span>/iu.exec(block)
    const description = summary ?? /<p\b[^>]*class\s*=\s*["'][^"']*\bres-desc\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/iu.exec(block)
    const snippet = description === null ? undefined : clean(htmlText(description[1] ?? ''), 320)
    seen.add(url)
    sources.push({ title, url, ...(snippet === undefined || snippet === '' ? {} : { snippet }) })
  }
  return sources
}

/** Parse an RSS/Atom feed rendered as XML. */
export function parseBingRss(xml: string): SearchSource[] {
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  for (const item of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/giu)) {
    const block = item[1] ?? ''
    const field = (tag: string): string => {
      const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'iu').exec(block)
      return (match?.[1] ?? '').replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/u, '$1')
    }
    const url = httpUrl(field('link'))
    const title = clean(htmlText(decodeEntities(field('title'))), 220)
    if (url === undefined || title === '' || seen.has(url)) continue
    const snippet = clean(htmlText(decodeEntities(field('description'))), 320)
    const pubDate = field('pubDate')
    const date = extractDate(pubDate) ?? extractDate(`${title} ${snippet}`)
    seen.add(url)
    sources.push({ title, url, ...(snippet === '' ? {} : { snippet }), ...(date === undefined ? {} : { date }) })
  }
  return sources
}

const SO360: Engine = { name: '360', url: query => `https://www.so.com/s?q=${encodeURIComponent(query)}`, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5', parse: parseSo360 }
const BING_RSS: Engine = { name: 'BingRSS', url: query => `https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`, accept: 'application/rss+xml,application/xml,text/xml,text/html;q=0.5', parse: parseBingRss }
const BAIDU: Engine = { name: 'Baidu', url: query => `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5', parse: parseBaidu }
const DUCK: Engine = { name: 'DuckDuckGo', url: query => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, accept: 'text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5', parse: parseDuckDuckGo }

const GENERIC_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'and', 'or', 'with', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'from', 'that', 'this', 'these', 'those', 'as', 'it', 'its', 'how', 'what', 'who',
  'whom', 'when', 'where', 'which', 'why', 'does', 'do', 'did', 'can', 'could', 'should', 'would', 'will',
  'about', 'into', 'than', 'then', 'also', 'more', 'most', 'not', 'no', 'but', 'if', 'so', 'up', 'out', 'over',
  'under', 'again', 'further', 'once', 'here', 'there', 'all', 'any', 'both', 'each', 'few', 'other', 'some',
  'such', 'only', 'own', 'same', 'too', 'very', 'just', 'now',
])

export function queryTerms(query: string): string[] {
  const output = new Set<string>()
  for (const match of query.toLowerCase().matchAll(/[a-z]{2,}|[0-9]+|[\u3400-\u9fff]+/gu)) {
    const token = match[0]
    if (/^[\u3400-\u9fff]+$/u.test(token)) {
      if (token.length < 2) continue
      if (token.length === 2) output.add(token)
      else for (let i = 0; i < token.length - 1; i += 1) output.add(token.slice(i, i + 2))
    } else output.add(token)
  }
  return [...output].filter(term => !GENERIC_STOPWORDS.has(term))
}

/** Normalize a query for exact duplicate detection. */
export function normalizeQuery(query: string): string {
  return query.toLowerCase().trim().replace(/\s+/gu, ' ')
}

/** Jaccard similarity of meaningful query terms. */
export function querySimilarity(left: string, right: string): number {
  const a = new Set(queryTerms(left))
  const b = new Set(queryTerms(right))
  if (a.size === 0 || b.size === 0) return normalizeQuery(left) === normalizeQuery(right) ? 1 : 0
  let shared = 0
  for (const term of a) if (b.has(term)) shared += 1
  return shared / (a.size + b.size - shared)
}

/** Generic relevance scoring: rank by term matches and phrases, rejecting results with no meaningful match. */
export function relevant(sources: SearchSource[], query: string): SearchSource[] {
  const wanted = queryTerms(query)
  if (wanted.length === 0) return sources
  const phrases = [...query.matchAll(/["“”]([^"“”]{2,80})["“”]/gu)].map(match => (match[1] ?? '').toLowerCase()).filter(Boolean)
  const minMatches = wanted.length >= 4 ? 2 : 1
  return sources.map((source, index) => {
    const title = source.title.toLowerCase()
    const snippet = (source.snippet ?? '').toLowerCase()
    let score = 0
    let matched = 0
    for (const term of wanted) {
      const inTitle = title.includes(term)
      const inSnippet = snippet.includes(term)
      if (inTitle || inSnippet) matched += 1
      score += (inTitle ? 2 : 0) + (inSnippet ? 1 : 0)
    }
    const phraseHit = phrases.some(phrase => `${title} ${snippet}`.includes(phrase))
    if (phraseHit) score += 4
    return { source, score, matched, phraseHit, index }
  }).filter(item => item.matched >= minMatches || (item.phraseHit && item.matched >= 1))
    .sort((a, b) => b.score - a.score || a.index - b.index).map(item => item.source)
}

function clip(value: string, max: number): string { return value.length <= max ? value : `${value.slice(0, max - 1)}…` }

export class SearchClient {
  private readonly seen: { normalized: string; cluster: number }[] = []
  private readonly clusters: { id: number; normalized: string; rewrites: number }[] = []
  private readonly seenUrls = new Set<string>()
  private noNewInfoStreak = 0
  private consecutiveFailures = 0
  private nextClusterId = 0

  constructor(private readonly http: HttpClient) {}

  private bestCluster(normalized: string): { id: number; normalized: string; rewrites: number } | undefined {
    let best: { cluster: { id: number; normalized: string; rewrites: number }; similarity: number } | undefined
    for (const cluster of this.clusters) {
      const similarity = querySimilarity(cluster.normalized, normalized)
      if (similarity >= QUERY_SIMILARITY_THRESHOLD && (best === undefined || similarity > best.similarity)) best = { cluster, similarity }
    }
    return best?.cluster
  }

  /** Return a rejection reason when a query repeats exactly or exceeds the synonym rewrite limit. */
  duplicateReason(query: string): string | undefined {
    const normalized = normalizeQuery(query)
    for (const previous of this.seen) {
      if (previous.normalized === normalized) return `query "${clip(query, 80)}" was already searched; do not repeat the exact same query; change the search strategy or use existing evidence`
    }
    const cluster = this.bestCluster(normalized)
    if (cluster !== undefined && cluster.rewrites >= MAX_SYNONYM_REWRITES) {
      return `synonym rewrite limit (${MAX_SYNONYM_REWRITES}) reached for "${clip(cluster.normalized, 80)}"; stop rewording the same query and answer from existing evidence or fetch a specific new URL`
    }
    return undefined
  }

  /** Structured stop prompt when recent searches are failing or returning no new sources. */
  stopReason(): { code: string; message: string } | undefined {
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_SEARCH_FAILURES) {
      return { code: 'SEARCH_REPEATED_FAILURE', message: `web_search failed ${this.consecutiveFailures} times in a row; stop repeating the same search strategy, switch to web_fetch on a specific source, or answer from existing evidence` }
    }
    if (this.noNewInfoStreak >= MAX_SEARCH_NO_NEW_INFO) {
      return { code: 'SEARCH_NO_NEW_INFO', message: `recent searches produced no new sources ${this.noNewInfoStreak} times in a row; stop searching and answer from existing evidence, or fetch a specific new URL with web_fetch` }
    }
    return undefined
  }

  isDuplicate(query: string): boolean {
    return this.duplicateReason(query) !== undefined
  }

  async search(query: string, deadlineAt?: number): Promise<{ sources: SearchSource[]; engine: string; truncated: boolean; newSources: number; noNewInfoStreak: number }> {
    const normalized = normalizeQuery(query)
    if (normalized === '') throw new SearchError('INVALID_ARGUMENTS', 'query must not be blank')
    const duplicate = this.duplicateReason(normalized)
    if (duplicate !== undefined) throw new SearchError('DUPLICATE_QUERY', duplicate)
    const existingCluster = this.bestCluster(normalized)
    if (existingCluster !== undefined) existingCluster.rewrites += 1
    else this.clusters.push({ id: this.nextClusterId++, normalized, rewrites: 0 })
    const cluster = existingCluster ?? this.clusters[this.clusters.length - 1]!
    this.seen.push({ normalized, cluster: cluster.id })
    const chinese = /[\u3400-\u9fff]/u.test(normalized)
    const engines = [SO360, BING_RSS, BAIDU, DUCK]
    const reasons: string[] = []
    const collected: SearchSource[] = []
    const localUrls = new Set<string>()
    const usedEngines: string[] = []
    let truncated = false
    for (const engine of engines) {
      const remaining = deadlineAt === undefined ? SEARCH_REQUEST_TIMEOUT_MS : deadlineAt - Date.now()
      if (remaining < MIN_FETCH_TIME_MS) { reasons.push(`${engine.name}: tool time budget exhausted`); break }
      try {
        const response = await this.http.request(engine.url(normalized), {
          headers: { accept: engine.accept, 'accept-language': chinese ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9,zh-CN;q=0.5', 'cache-control': 'no-cache' },
          maxRedirections: 3,
          timeoutMs: Math.min(SEARCH_REQUEST_TIMEOUT_MS, remaining),
        })
        const contentType = headerValue(response.headers, 'content-type').toLowerCase()
        const allowed = contentType === '' || ['text/html', 'application/xhtml+xml', 'text/plain', 'application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml'].some(type => contentType.includes(type))
        if (!allowed) {
          reasons.push(`${engine.name}: unsupported content-type`)
          continue
        }
        const body = response.body.toString('utf8')
        if (/(安全验证|验证码|captcha)/iu.test(`${headerValue(response.headers, 'content-type')} ${body.slice(0, 4000)}`)) {
          reasons.push(`${engine.name}: verification page`); continue
        }
        const parsed = relevant(engine.parse(body), normalized)
        if (parsed.length === 0) { reasons.push(`${engine.name}: no relevant results`); continue }
        usedEngines.push(engine.name)
        if (parsed.length > MAX_SEARCH_RESULTS) truncated = true
        for (const source of parsed.slice(0, 20)) {
          if (collected.length >= MAX_SEARCH_RESULTS) { truncated = true; break }
          const url = clip(source.url, 800)
          if (localUrls.has(url)) continue
          localUrls.add(url)
          const date = source.date ?? extractDate(`${source.title} ${source.snippet ?? ''}`)
          collected.push({ title: clip(source.title, 200), url, ...(source.snippet === undefined ? {} : { snippet: clip(source.snippet, 300) }), ...(date === undefined ? {} : { date }) })
        }
        if (collected.length >= SEARCH_TARGET_RESULTS) break
      } catch (error) {
        reasons.push(`${engine.name}: ${error instanceof HttpError ? error.message : 'request failed'}`)
      }
    }
    if (collected.length === 0) {
      this.consecutiveFailures += 1
      throw new SearchError('SEARCH_FAILED', reasons.join('; ').slice(0, 600))
    }
    let newSources = 0
    for (const source of collected) {
      if (!this.seenUrls.has(source.url)) { this.seenUrls.add(source.url); newSources += 1 }
    }
    if (newSources === 0) this.noNewInfoStreak += 1
    else this.noNewInfoStreak = 0
    this.consecutiveFailures = 0
    return { sources: collected, engine: usedEngines.join('+'), truncated, newSources, noNewInfoStreak: this.noNewInfoStreak }
  }
}
