/** Append-only, credential-redacted benchmark trace writer. */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Redactor, sanitizePromptText } from './redact.ts'

export type TraceRole = 'system' | 'user' | 'context' | 'assistant' | 'tool'

export interface TraceInput {
  role: TraceRole
  content?: string
  name?: string
  arguments?: Record<string, unknown>
  result?: string
  /** Real assistant turn number. Omitted records inherit the latest turn. */
  turn?: number
  /** Tool invocation start time. Non-tool records omit this and use append time. */
  time?: number
  end_time?: number
}

function clip(value: string, max = 12_000): string {
  if (value.length <= max) return value
  return `${value.slice(0, max - 24)}\n…[trace truncated]`
}

function boundValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return clip(value)
  if (depth > 20 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 200).map(item => boundValue(item, depth + 1))
  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) output[key] = boundValue(item, depth + 1)
  return output
}

/** Allocate an absolute, self-owned trace path under the task working directory. */
export function newRunPaths(cwd: string): { runId: string; runDir: string; tracePath: string; toolResultDir: string; attachmentDir: string } {
  const runId = `${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`
  const runDir = `${cwd.replace(/[\\/]+$/u, '')}\\.my-dsh\\runs\\${runId}`
  const toolResultDir = `${runDir}\\tool-results`
  const attachmentDir = `${runDir}\\attachments`
  return { runId, runDir, tracePath: `${runDir}\\trace.jsonl`, toolResultDir, attachmentDir }
}

export class TraceWriter {
  private readonly fd: number
  private seq = 0
  private lastTurn = 1
  private closed = false

  constructor(
    readonly path: string,
    private readonly redactor: Redactor,
    private readonly prompt: string,
  ) {
    mkdirSync(dirname(path), { recursive: true })
    this.fd = openSync(path, 'a')
  }

  append(record: TraceInput): void {
    if (this.closed) throw new Error('trace is already closed')
    if (record.turn !== undefined && Number.isInteger(record.turn) && record.turn >= 1) this.lastTurn = record.turn
    const eventTime = record.time ?? Date.now()
    const base: Record<string, unknown> = {
      seq: this.seq,
      turn: this.lastTurn,
      time: eventTime,
      role: record.role,
    }
    if (record.role === 'tool') {
      base.name = record.name ?? 'unknown'
      base.arguments = boundValue(this.redactor.value(record.arguments ?? {}))
      base.result = clip(sanitizePromptText(record.result ?? '', this.prompt, this.redactor))
      if (record.end_time !== undefined) {
        // Wall-clock timestamps can tie, but a tool must never appear to end
        // before it started.
        base.end_time = Math.max(eventTime, record.end_time)
      }
    } else {
      base.content = clip(sanitizePromptText(record.content ?? '', this.prompt, this.redactor))
    }
    const line = `${JSON.stringify(base)}\n`
    writeSync(this.fd, line, undefined, 'utf8')
    this.seq += 1
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { fsyncSync(this.fd) } finally { closeSync(this.fd) }
  }

  get records(): number { return this.seq }
  get filePath(): string { return this.path }
}

export function traceFileExists(path: string): boolean {
  return existsSync(path)
}
