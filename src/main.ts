/** CLI entry for the standalone compiled my-dsh agent. */
import { formatResult, runTask, type Invocation } from './agent.ts'
import { Redactor } from './redact.ts'

export const USAGE = 'usage: my-dsh --baseurl <model-url> --key <temporary-credential> prompt "<full prompt>"'

export function parseInvocation(args: string[]): Invocation {
  if (args.length !== 6 || args[0] !== '--baseurl' || args[2] !== '--key' || args[4] !== 'prompt') throw new Error(USAGE)
  let baseUrl: URL
  try { baseUrl = new URL(args[1] ?? '') } catch { throw new Error('--baseurl must be an absolute http(s) URL') }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') throw new Error('--baseurl must use http or https')
  if (baseUrl.username !== '' || baseUrl.password !== '' || baseUrl.search !== '' || baseUrl.hash !== '') throw new Error('--baseurl must not contain credentials, query, or fragment')
  if ((args[3] ?? '') === '') throw new Error('--key must not be empty')
  const prompt = args[5] ?? ''
  if (prompt.trim() === '') throw new Error('prompt must not be blank')
  return { baseUrl: args[1]!, key: args[3]!, prompt }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  let invocation: Invocation | undefined
  try {
    invocation = parseInvocation(args)
    const result = await runTask(invocation)
    await new Promise<void>((resolveWrite, rejectWrite) => {
      process.stdout.write(formatResult(result), error => error === undefined || error === null ? resolveWrite() : rejectWrite(error))
    })
    return 0
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error)
    if (invocation !== undefined) message = new Redactor(invocation.key).text(message)
    process.stderr.write(`my-dsh: ${message.replace(/\s+/gu, ' ').trim().slice(0, 4000)}\n`)
    return 1
  }
}

void main().then(code => { process.exitCode = code }).catch(error => {
  process.stderr.write(`my-dsh: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
