/** Credential and signed-attachment-link redaction for exposed text and trace. */
export class Redactor {
  private readonly literals: string[]

  constructor(secret?: string) {
    const values: string[] = []
    if (secret !== undefined && secret !== '') {
      values.push(secret)
      try {
        const encoded = encodeURIComponent(secret)
        if (encoded !== secret) values.push(encoded)
      } catch { /* literal redaction still applies */ }
    }
    this.literals = [...new Set(values)].sort((a, b) => b.length - a.length)
  }

  text(value: string): string {
    let result = value
    for (const literal of this.literals) result = result.split(literal).join('[REDACTED]')
    return result
  }

  /** Deep-redact every string in a plain JSON value before logging/tracing. */
  value(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') return this.text(value)
    if (depth > 40 || value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(item => this.value(item, depth + 1))
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) output[key] = this.value(item, depth + 1)
    return output
  }
}

const MARKDOWN_LINK = /(!?)\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/gu
const ATTACHMENT_LABEL = /^附件(?:\s*\d+)?$/u

/** Parse Markdown image/file links whose label is an attachment number. */
export function extractAttachments(prompt: string): { url: string; label: string; image: boolean }[] {
  const found: { url: string; label: string; image: boolean }[] = []
  const seen = new Set<string>()
  for (const match of prompt.matchAll(MARKDOWN_LINK)) {
    const label = (match[2] ?? '').trim()
    const url = (match[3] ?? match[4] ?? '').trim()
    if (url === '' || seen.has(url)) continue
    if (!ATTACHMENT_LABEL.test(label) && !/^附件/u.test(label)) continue
    if (!/^https?:\/\//iu.test(url)) continue
    seen.add(url)
    found.push({ url, label: label || '附件', image: (match[1] ?? '') === '!' })
  }
  return found
}

/** Replace signed attachment links by their labels and remove the credential. */
export function sanitizePromptText(text: string, prompt: string, redactor: Redactor): string {
  const attachments = extractAttachments(prompt)
  let output = text.replace(MARKDOWN_LINK, (whole, _bang: string, label: string, angle?: string, bare?: string) => {
    const url = (angle ?? bare ?? '').trim()
    const known = attachments.find(item => item.url === url)
    if (known !== undefined) return known.label
    if (ATTACHMENT_LABEL.test(label.trim())) return label.trim() || '附件'
    return whole
  })
  for (const attachment of attachments.sort((a, b) => b.url.length - a.url.length)) {
    output = output.split(attachment.url).join(attachment.label)
  }
  return redactor.text(output)
}
