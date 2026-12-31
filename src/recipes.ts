/** Data-driven source recipes: URL pattern to API template plus JSON field extraction. */
import { readFileSync } from 'node:fs'

export interface SourceRecipe {
  id: string
  hosts?: string[]
  urlPattern?: string
  api: string
  headers?: Record<string, string>
  fields?: Record<string, string>
  note?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateRecipe(raw: unknown, index: number): SourceRecipe {
  if (!isRecord(raw)) throw new Error(`recipe[${index}] must be an object`)
  const id = raw.id
  const api = raw.api
  if (typeof id !== 'string' || id.trim() === '') throw new Error(`recipe[${index}].id must be a non-empty string`)
  if (typeof api !== 'string' || api.trim() === '') throw new Error(`recipe[${index}].api must be a non-empty string`)
  const recipe: SourceRecipe = { id: id.trim(), api: api.trim() }
  if (raw.hosts !== undefined) {
    if (!Array.isArray(raw.hosts) || raw.hosts.some(host => typeof host !== 'string' || host.trim() === '')) throw new Error(`recipe ${recipe.id}: hosts must be an array of non-empty strings`)
    recipe.hosts = raw.hosts.map(host => host.trim().toLowerCase())
  }
  if (raw.urlPattern !== undefined) {
    if (typeof raw.urlPattern !== 'string' || raw.urlPattern === '') throw new Error(`recipe ${recipe.id}: urlPattern must be a non-empty string`)
    try { new RegExp(raw.urlPattern, 'iu') } catch { throw new Error(`recipe ${recipe.id}: urlPattern is not a valid regular expression`) }
    recipe.urlPattern = raw.urlPattern
  }
  if (raw.headers !== undefined) {
    if (!isRecord(raw.headers) || Object.values(raw.headers).some(value => typeof value !== 'string')) throw new Error(`recipe ${recipe.id}: headers must map names to strings`)
    recipe.headers = Object.fromEntries(Object.entries(raw.headers).map(([key, value]) => [key, String(value)]))
  }
  if (raw.fields !== undefined) {
    if (!isRecord(raw.fields) || Object.values(raw.fields).some(value => typeof value !== 'string')) throw new Error(`recipe ${recipe.id}: fields must map labels to JSON paths`)
    recipe.fields = Object.fromEntries(Object.entries(raw.fields).map(([key, value]) => [key, String(value)]))
  }
  if (raw.note !== undefined) {
    if (typeof raw.note !== 'string') throw new Error(`recipe ${recipe.id}: note must be a string`)
    recipe.note = raw.note
  }
  return recipe
}

/** Parse and validate a recipe array from JSON text. */
export function parseRecipes(text: string): SourceRecipe[] {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error('recipes must be valid JSON') }
  if (!Array.isArray(parsed)) throw new Error('recipes must be a JSON array')
  const seen = new Set<string>()
  const recipes = parsed.map(validateRecipe)
  for (const recipe of recipes) {
    if (seen.has(recipe.id)) throw new Error(`duplicate recipe id: ${recipe.id}`)
    seen.add(recipe.id)
  }
  return recipes
}

/** Resolve a recipe matching the URL (or an explicitly named recipe). */
export function matchRecipe(url: URL, recipes: readonly SourceRecipe[], name?: string): SourceRecipe | undefined {
  if (name !== undefined && name !== '') {
    const named = recipes.find(recipe => recipe.id === name)
    if (named !== undefined) return named
    return undefined
  }
  return recipes.find(recipe => {
    if (recipe.hosts !== undefined && !recipe.hosts.includes(url.hostname.toLowerCase())) return false
    if (recipe.urlPattern !== undefined) {
      const regex = new RegExp(recipe.urlPattern, 'iu')
      if (!regex.test(url.href)) return false
    }
    return recipe.hosts !== undefined || recipe.urlPattern !== undefined
  })
}

/** Expand `{url}`, `{hostname}`, `{pathname}`, `{search}`, `{1}` captures, and `{q.name}` query parameters. */
export function expandRecipeApi(template: string, url: URL, pattern?: string): string {
  let match: RegExpExecArray | null = null
  if (pattern !== undefined) {
    try { match = new RegExp(pattern, 'iu').exec(url.href) } catch { match = null }
  }
  return template.replace(/\{([^{}]+)\}/gu, (whole, token: string) => {
    if (token === 'url') return url.href
    if (token === 'hostname') return url.hostname
    if (token === 'pathname') return url.pathname
    if (token === 'path') return url.pathname
    if (token === 'search') return url.search
    if (/^\d+$/u.test(token)) return match?.[Number(token)] ?? ''
    if (token.startsWith('q.')) return url.searchParams.get(token.slice(2)) ?? ''
    return whole
  })
}

function pathTokens(path: string): (string | number)[] {
  const tokens: (string | number)[] = []
  for (const segment of path.split('.')) {
    if (segment === '') continue
    const matches = [...segment.matchAll(/([^[\]]+)|\[(\d+)\]/gu)]
    for (const match of matches) {
      if (match[1] !== undefined) tokens.push(match[1])
      else if (match[2] !== undefined) tokens.push(Number(match[2]))
    }
  }
  return tokens
}

/** Read a value from parsed JSON with a dotted path such as `data.owner.name` or `data.items[0].title`. */
export function getJsonPath(value: unknown, path: string): unknown {
  let current: unknown = value
  for (const token of pathTokens(path)) {
    if (typeof token === 'number') {
      if (!Array.isArray(current) || token < 0 || token >= current.length) return undefined
      current = current[token]
    } else {
      if (!isRecord(current)) return undefined
      current = current[token]
    }
  }
  return current
}

function formatField(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(formatField).filter(Boolean).join('\n')
  if (typeof value === 'object') {
    try { return JSON.stringify(value) } catch { return String(value) }
  }
  return String(value)
}

/** Render configured fields from a parsed JSON response into labeled text lines. */
export function extractRecipeText(payload: unknown, recipe: SourceRecipe): string {
  const lines: string[] = []
  if (recipe.fields !== undefined) {
    for (const [label, path] of Object.entries(recipe.fields)) {
      const text = formatField(getJsonPath(payload, path)).trim()
      if (text !== '') lines.push(`${label}：${text}`)
    }
  }
  if (lines.length === 0) {
    try { lines.push(JSON.stringify(payload)) } catch { lines.push(String(payload)) }
  }
  return lines.join('\n')
}

/** Load recipes from MY_DSH_RECIPES (inline JSON) or MY_DSH_RECIPES_FILE (path). */
export function loadRecipes(env: NodeJS.ProcessEnv = process.env): SourceRecipe[] {
  const inline = env.MY_DSH_RECIPES
  const file = env.MY_DSH_RECIPES_FILE
  if (inline !== undefined && inline.trim() !== '') return parseRecipes(inline)
  if (file !== undefined && file.trim() !== '') {
    let text: string
    try { text = readFileSync(file, 'utf8') } catch (error) { throw new Error(`cannot read MY_DSH_RECIPES_FILE: ${error instanceof Error ? error.message : String(error)}`) }
    return parseRecipes(text)
  }
  return []
}
