import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import https from 'node:https'
import zlib from 'node:zlib'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testsDir = dirname(fileURLToPath(import.meta.url))
const integrationDir = resolve(testsDir, '..')
const repoRoot = resolve(integrationDir, '..', '..')
const nodeExe = join(integrationDir, '.runtime', 'node.exe')
const esmEntry = join(integrationDir, 'dist', 'my-dsh.mjs')
const rootExe = join(repoRoot, 'my-dsh.exe')
const testRoot = join(integrationDir, '.runtime', 'test-tmp')
mkdirSync(testRoot, { recursive: true })
const SECRET = 'sk-local-test-secret-9f3a7c'
const BASE_TOOLS = ['load_skill', 'todo_write']
const FILE_TOOLS = [...BASE_TOOLS, 'read', 'read_image', 'glob', 'grep', 'write_file']
const ALL_TOOLS = [...FILE_TOOLS, 'web_search', 'web_fetch', 'js_exec', 'decode', 'decrypt']

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

async function listen(server) {
  await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', resolveListen) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server did not bind TCP')
  return address.port
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise(resolveClose => server.close(() => resolveClose()))
}

function makeWork(prefix) { return mkdtempSync(join(testRoot, prefix)) }

function cleanEnv() {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy|node_options|node_extra_ca_certs|my_dsh_.*|tavily_api_key)$/iu.test(name)) delete env[name]
  }
  return env
}

function agentEnv(proxyUrl, extra = {}) {
  const env = cleanEnv()
  env.HTTP_PROXY = proxyUrl
  env.HTTPS_PROXY = proxyUrl
  env.NO_PROXY = ''
  env.NODE_OPTIONS = '--max-old-space-size=8192'
  env.TAVILY_API_KEY = ''
  return { ...env, ...extra }
}

async function runAgent({ args, cwd, env, exe = false, timeoutMs = 60000 }) {
  const command = exe ? rootExe : nodeExe
  const finalArgs = exe ? args : [esmEntry, ...args]
  const child = spawn(command, finalArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  const code = await new Promise((resolveClose, rejectClose) => {
    child.once('error', rejectClose)
    child.once('close', value => resolveClose(value))
  })
  clearTimeout(timer)
  return { code, stdout, stderr }
}

function parseHbResult(stdout) {
  const opens = stdout.match(/<hb_result>/gu) ?? []
  const closes = stdout.match(/<\/hb_result>/gu) ?? []
  assert.equal(opens.length, 1, 'exactly one opening marker')
  assert.equal(closes.length, 1, 'exactly one closing marker')
  const match = /^<hb_result>\r?\n([\s\S]*?)\r?\n<\/hb_result>\r?\n?$/u.exec(stdout)
  assert.ok(match, `stdout must contain only the result block: ${JSON.stringify(stdout.slice(0, 300))}`)
  const parsed = JSON.parse(match[1])
  assert.equal(typeof parsed, 'object')
  return parsed
}

function validateTrace(tracePath, secret) {
  assert.equal(isAbsolute(tracePath), true)
  assert.equal(tracePath.endsWith('.jsonl'), true)
  assert.equal(existsSync(tracePath), true)
  const raw = readFileSync(tracePath, 'utf8')
  assert.equal(raw.includes(secret), false, 'trace must not contain plaintext key')
  assert.equal(raw.includes('\n\n'), false, 'trace must not contain blank lines')
  assert.equal(raw.endsWith('\n'), true)
  const lines = raw.slice(0, -1).split('\n')
  assert.ok(lines.length >= 1)
  const records = lines.map((line, index) => {
    const record = JSON.parse(line)
    assert.equal(record.seq, index)
    assert.equal(Number.isInteger(record.turn) && record.turn >= 1, true)
    assert.equal(Number.isFinite(record.time), true)
    assert.ok(['system', 'user', 'context', 'assistant', 'tool'].includes(record.role))
    const allowedKeys = record.role === 'tool'
      ? ['seq', 'turn', 'time', 'role', 'name', 'arguments', 'result', 'end_time']
      : ['seq', 'turn', 'time', 'role', 'content']
    for (const key of Object.keys(record)) assert.ok(allowedKeys.includes(key), `trace record role=${record.role} has platform-forbidden field ${key}`)
    if (record.role === 'tool') {
      assert.equal(typeof record.name, 'string')
      assert.equal(typeof record.arguments === 'object' && record.arguments !== null && !Array.isArray(record.arguments), true)
      assert.equal(typeof record.result, 'string')
      assert.equal(Number.isFinite(record.end_time), true, `tool seq ${record.seq} must have numeric end_time`)
      assert.equal(record.end_time >= record.time, true, `tool seq ${record.seq} end_time ${record.end_time} must be >= time ${record.time}`)
    } else assert.equal(typeof record.content, 'string')
    return record
  })
  return { raw, lines, records }
}

function expandToolResult(message) {
  const parsed = JSON.parse(message.content)
  if (parsed.pruned === true) {
    assert.equal(typeof parsed.full_result_path, 'string')
    assert.ok(parsed.full_result_path.length > 0)
    assert.ok(parsed.summary.length > 0)
    return { ...JSON.parse(readFileSync(parsed.full_result_path, 'utf8')), _wasPruned: true }
  }
  return parsed
}

function completion(message, finishReason = 'stop') {
  return { id: 'chatcmpl-test', object: 'chat.completion', created: 1_800_000_000, model: 'platform-assigned', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
}

function toolCall(id, name, args) { return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } } }

let tlsFixtureCache
function tlsFixture() {
  if (tlsFixtureCache !== undefined) return tlsFixtureCache
  const dir = join(testRoot, 'https-fixture')
  mkdirSync(dir, { recursive: true })
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    const configPath = join(dir, 'openssl.cnf')
    writeFileSync(configPath, [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '[dn]',
      'CN = gateway.secure.invalid',
      '[v3_req]',
      'subjectAltName = @alt_names',
      'basicConstraints = critical,CA:TRUE',
      'keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign',
      'extendedKeyUsage = serverAuth',
      '[alt_names]',
      'DNS.1 = gateway.secure.invalid',
      'DNS.2 = www.baidu.com',
      'DNS.3 = cn.bing.com',
      'DNS.4 = www.bing.com',
      'DNS.5 = html.duckduckgo.com',
      'DNS.6 = www.so.com',
      'DNS.7 = www.bilibili.com',
      'DNS.8 = api.bilibili.com',
      '',
    ].join('\n'))
    const result = spawnSync(process.env.MY_DSH_OPENSSL ?? 'openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-keyout', keyPath, '-out', certPath, '-config', configPath, '-extensions', 'v3_req',
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, OPENSSL_CONF: configPath } })
    assert.equal(result.status, 0, `openssl certificate generation failed: ${result.stderr ?? result.error}`)
  }
  tlsFixtureCache = { keyPath, certPath, key: readFileSync(keyPath), cert: readFileSync(certPath) }
  return tlsFixtureCache
}

/** Mock Chat Completions gateway; optionally TLS for the HTTPS_PROXY + extra-CA acceptance test. */
async function startGateway(handler, options = {}) {
  const requests = []
  const listener = (req, res) => {
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8')
      let body = {}
      try { body = JSON.parse(text) } catch { /* tests may assert invalid input separately */ }
      if (options.requireProxyHeader !== false && req.headers['x-via-test-proxy'] !== 'yes') {
        res.statusCode = 418
        res.end(JSON.stringify({ error: 'request did not pass through required test proxy' }))
        return
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, bodyText: text })
      const reply = await handler(body, requests.length - 1, req)
      res.statusCode = reply?.status ?? 200
      res.setHeader('content-type', reply?.contentType ?? 'application/json')
      res.end(reply?.raw ?? JSON.stringify(reply?.body ?? reply))
    })().catch(error => { res.statusCode = 500; res.end(JSON.stringify({ error: String(error) })) })
  }
  const server = options.https === true ? https.createServer({ key: tlsFixture().key, cert: tlsFixture().cert }, listener) : http.createServer(listener)
  const port = await listen(server)
  return { server, port, requests, close: () => closeServer(server) }
}

/** Local HTTP proxy: routes fake hostnames to local servers, records every absolute URL. */
async function startHttpProxy(routes) {
  const requests = []
  const connectTargets = []
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      let parsed
      try { parsed = new URL(req.url) } catch { res.statusCode = 400; res.end('bad absolute proxy URL'); return }
      requests.push({ method: req.method, url: parsed.href, hostname: parsed.hostname, port: parsed.port, path: parsed.pathname + parsed.search, headers: req.headers, bodyText: body.toString('utf8') })
      const route = routes[parsed.hostname]
      if (route === undefined) { res.statusCode = 502; res.end('test proxy has no route'); return }
      if (typeof route === 'function') { await route(req, res, body, parsed); return }
      const upstream = http.request({ host: '127.0.0.1', port: route.port, method: req.method, path: parsed.pathname + parsed.search, headers: { ...req.headers, host: parsed.host, 'x-via-test-proxy': 'yes' } }, response => {
        res.writeHead(response.statusCode ?? 502, response.headers)
        response.pipe(res)
      })
      upstream.on('error', error => { res.statusCode = 502; res.end(String(error)) })
      upstream.end(body)
    })()
  })
  server.on('connect', (req, clientSocket, head) => {
    connectTargets.push(req.url)
    const [host, portText] = String(req.url).split(':')
    const route = routes[host]
    if (route === undefined || route.connectPort === undefined) { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return }
    const upstream = net.connect(route.connectPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    clientSocket.on('error', () => upstream.destroy())
    void portText
  })
  const port = await listen(server)
  return { server, port, url: `http://127.0.0.1:${port}`, requests, connectTargets, close: () => closeServer(server) }
}

async function withTempWork(name, fn) {
  const cwd = makeWork(name)
  try { await fn(cwd) } finally { rmSync(cwd, { recursive: true, force: true }) }
}

test('ESM entry completes via HTTP_PROXY, exposes only the whitelist, writes answer.txt, emits valid trace and redacts key', { timeout: 120_000 }, async () => {
  await withTempWork('esm-happy-', async cwd => {
    const gateway = await startGateway((body, index) => index === 0
      ? completion({ content: null, tool_calls: [toolCall('call_write_1', 'write_file', { path: 'answer.txt', content: '42' })] }, 'tool_calls')
      : completion({ content: `答案是 42（echo ${SECRET}）` }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43210/v1', '--key', SECRET, 'prompt', '求 19 与 23 的和并写入 answer.txt'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, `agent failed: ${result.stderr}`)
      assert.equal(result.stderr, '')
      assert.equal(proxy.requests.length, 2, 'two model calls must both traverse HTTP proxy')
      assert.equal(proxy.requests.every(r => r.hostname === 'gateway.invalid' && r.method === 'POST' && r.url === 'http://gateway.invalid:43210/v1/chat/completions'), true)
      assert.equal(proxy.requests.every(r => r.headers.authorization === `Bearer ${SECRET}`), true)
      assert.equal(gateway.requests.length, 2)
      const first = gateway.requests[0].body
      assert.equal(first.stream, false)
      assert.equal(first.model, 'deepseek-chat')
      assert.deepEqual(first.tools.map(tool => tool.function.name).sort(), [...FILE_TOOLS].sort(), 'file task exposes only the base and file tool groups')
      assert.equal(first.tools.some(tool => ['web_search', 'web_fetch', 'js_exec', 'decode', 'decrypt'].includes(tool.function.name)), false)
      const system = first.messages[0].content
      assert.equal(typeof system, 'string')
      assert.equal(system.length < 2500, true, `system prompt should be slim, got ${system.length}`)
      for (const banned of ['Bilibili', '知乎', 'Sina', 'Anthropic', 'Expert']) assert.equal(system.includes(banned), false, `system prompt must not carry task-specific rule ${banned}`)
      assert.match(system, /32 tool calls total, 5 web_search calls, 10 web_fetch calls, 16 js_exec calls; model rounds are not capped/u)
      assert.equal(first.messages[1].role, 'user')
      assert.equal(first.messages[1].content, '求 19 与 23 的和并写入 answer.txt')
      assert.equal(first.messages[2].role, 'user')
      assert.match(first.messages[2].content, /\[Loaded skill: files\]/u, 'matched skill guidance is appended after the user prompt')
      const second = gateway.requests[1].body
      const toolMessage = second.messages.find(message => message.role === 'tool')
      assert.equal(toolMessage.tool_call_id, 'call_write_1')
      assert.equal(JSON.parse(toolMessage.content).ok, true)
      const parsed = parseHbResult(result.stdout)
      assert.match(parsed.answer, /42/u)
      assert.match(parsed.answer, /\[REDACTED\]/u)
      assert.equal(parsed.answer.includes(SECRET), false)
      assert.equal(result.stdout.includes(SECRET), false, 'stdout must not contain key')
      assert.equal(result.stderr.includes(SECRET), false)
      assert.equal(parsed.outputs.length, 1)
      assert.equal(isAbsolute(parsed.outputs[0].path), true)
      assert.equal(basename(parsed.outputs[0].path), 'answer.txt')
      assert.match(parsed.outputs[0].path, /[\\/]workspace[\\/]answer\.txt$/u)
      assert.equal(existsSync(join(cwd, 'answer.txt')), false, 'write_file must not pollute the Runner launch directory')
      assert.ok(parsed.outputs[0].content.trim().length > 0)
      assert.notEqual(parsed.outputs[0].content.trim(), '42', 'description must not paste the file content')
      assert.match(parsed.outputs[0].content, /write_file|生成|字节/u)
      assert.equal(parsed.outputs[0].content.length < 100, true)
      const outputFile = resolve(cwd, parsed.outputs[0].path)
      assert.equal(readFileSync(outputFile, 'utf8'), '42')
      const trace = validateTrace(parsed.trace, SECRET)
      assert.deepEqual(trace.records.map(r => r.role), ['user', 'context', 'assistant', 'tool', 'context', 'assistant'])
      assert.deepEqual(trace.records.map(r => r.turn), [1, 1, 1, 1, 2, 2], 'trace records the real assistant turn')
      assert.equal(trace.records[3].name, 'write_file')
      assert.deepEqual(trace.records[3].arguments, { path: 'answer.txt', content: '42' })
      const summary = JSON.parse(trace.records[4].content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'model_final')
      assert.equal(summary.model_usage_total_tokens, 240, 'model usage totals are recorded for settlement diagnostics')
      assert.equal(summary.last_model_request_bytes > 0, true)
      assert.ok(parsed.trace.startsWith(cwd))
      assert.equal(parsed.trace.includes('dsh-bench'), false)
      assert.equal(proxy.requests.some(r => /harness-bench|proxy-20/u.test(r.url)), false)
      if (process.env.MY_DSH_PRINT_SAMPLE === '1') {
        process.stdout.write(`\n=== MY_DSH_SAMPLE_STDOUT ===\n${result.stdout}=== MY_DSH_SAMPLE_TRACE ===\n${trace.raw}=== MY_DSH_SAMPLE_END ===\n`)
      }
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('decode/decrypt tools execute locally and return bounded structured results', { timeout: 120_000 }, async () => {
  await withTempWork('utility-tools-', async cwd => {
    const keyBytes = Buffer.from('k3y', 'utf8')
    const plain = Buffer.from('xor-secret-42', 'utf8')
    const encrypted = Buffer.from(plain.map((byte, index) => byte ^ keyBytes[index % keyBytes.length]))
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('u1', 'decode', { operation: 'base64_decode', input: 'NDI=' }),
          toolCall('u2', 'decode', { operation: 'hex_decode', input: '68656c6c6f' }),
          toolCall('u3', 'decode', { operation: 'url_decode', input: 'a%20b%2Bc' }),
          toolCall('u4', 'decode', { operation: 'rot13', input: 'Uryyb' }),
          toolCall('u5', 'decode', { operation: 'caesar', input: 'Khoor', shift: -3 }),
          toolCall('u6', 'decrypt', { method: 'xor', input: encrypted.toString('hex'), key: 'k3y', encoding: 'hex' }),
        ] }, 'tool_calls')
      : completion({ content: 'utilities-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43212/v1', '--key', SECRET, 'prompt', '验证本地解码工具'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'utilities-ok')
      const firstNames = gateway.requests[0].body.tools.map(tool => tool.function.name).sort()
      assert.deepEqual(firstNames, [...BASE_TOOLS, 'js_exec', 'decode', 'decrypt'].sort(), 'cipher task exposes base + code groups only')
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, expandToolResult(message)]))
      for (const id of ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']) assert.equal(outputs[id]._wasPruned, undefined, 'no mid-history rewrite before the fixed compaction boundary')
      assert.equal(outputs.u1.result, '42')
      assert.equal(Array.isArray(outputs.u1.cipher_checklist), true)
      assert.equal(outputs.u1.cipher_checklist.some(line => /Vigenere/u.test(line)), true)
      assert.equal(outputs.u1.cipher_checklist.some(line => /Bacon/u.test(line)), true)
      assert.match(outputs.u1.next_step, /js_exec/u)
      assert.equal(outputs.u2.result, 'hello')
      assert.equal(outputs.u3.result, 'a b+c')
      assert.equal(outputs.u4.result, 'Hello')
      assert.equal(outputs.u5.result, 'Hello')
      assert.equal(outputs.u6.result, 'xor-secret-42')
      assert.equal(outputs.u6.encoding, 'utf8')
      assert.equal(proxy.requests.length, 2)
      validateTrace(parsed.trace, SECRET)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('web_fetch honors optional headers, strips active HTML, caps 8000 chars, extracts JSON, and returns structured errors without raw pages', { timeout: 120_000 }, async () => {
  await withTempWork('web-fetch-', async cwd => {
    const docsRequests = {}
    const docs = http.createServer((req, res) => {
      const path = new URL(req.url, 'http://docs.invalid').pathname
      docsRequests[path] = req.headers
      if (path === '/good') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<html><head><title>Doc Title</title><script>SECRET_SCRIPT</script><style>.x{color:red}</style></head><body><nav>NAVMENU</nav><h1>Hello</h1><p>Useful content needle.</p><p><a href="/next">Next page</a></p><p>${'X'.repeat(9000)}</p><footer>FOOTER_SECRET</footer></body></html>`)
      } else if (path === '/binary') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end('SECRET_BINARY_RAW')
      } else if (path === '/forbidden') {
        res.writeHead(403, { 'content-type': 'text/html' }); res.end('<html>SECRET_FORBIDDEN_RAW</html>')
      } else if (path === '/captcha') {
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>安全验证</title></head><body>请输入验证码 SECRET_CAPTCHA_RAW</body></html>')
      } else if (path === '/visitor') {
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>Visitor System</title></head><body>SECRET_VISITOR_RAW</body></html>')
      } else if (path === '/empty') {
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title></title><script>window.__DATA__={}</script></head><body><div id="app"></div></body></html>')
      } else if (path === '/data.json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: true, title: 'JSON Title', items: [1, 2, 3] }))
      } else { res.writeHead(404); res.end('not found') }
    })
    const docsPort = await listen(docs)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('w1', 'web_fetch', { url: 'http://docs.invalid/good', user_agent: 'AcceptanceUA/1.0', referer: 'https://ref.example/', accept: 'text/html' }),
          toolCall('w2', 'web_fetch', { url: 'http://binary.invalid/binary' }),
          toolCall('w3', 'web_fetch', { url: 'http://forbidden.invalid/forbidden' }),
          toolCall('w4', 'web_fetch', { url: 'http://captcha.invalid/captcha' }),
          toolCall('w5', 'web_fetch', { url: 'http://visitor.invalid/visitor' }),
          toolCall('w6', 'web_fetch', { url: 'http://empty.invalid/empty' }),
          toolCall('w7', 'web_fetch', { url: 'http://json.invalid/data.json' }),
        ] }, 'tool_calls')
      : completion({ content: 'fetched' }))
    const proxy = await startHttpProxy({
      'gateway.invalid': { port: gateway.port }, 'docs.invalid': { port: docsPort }, 'binary.invalid': { port: docsPort },
      'forbidden.invalid': { port: docsPort }, 'captcha.invalid': { port: docsPort }, 'visitor.invalid': { port: docsPort },
      'empty.invalid': { port: docsPort }, 'json.invalid': { port: docsPort },
    })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43213/v1', '--key', SECRET, 'prompt', '验证网页抓取'], cwd, env: agentEnv(proxy.url), timeoutMs: 40_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'fetched')
      const rawMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(rawMessages.map(message => {
        const json = expandToolResult(message)
        return [message.tool_call_id, { raw: JSON.stringify(json), json }]
      }))
      assert.equal(outputs.w1.json.ok, true)
      assert.equal(outputs.w1.json.content_type, 'text/html')
      assert.equal(outputs.w1.json.title, 'Doc Title')
      assert.deepEqual(outputs.w1.json.links, [{ text: 'Next page', url: 'http://docs.invalid/next' }])
      assert.equal(outputs.w1.raw.length <= 8000, true)
      assert.equal(outputs.w1.json.text.length <= 8000, true)
      assert.equal(outputs.w1.json.truncated, true)
      assert.match(outputs.w1.json.text, /Useful content needle/u)
      assert.equal(outputs.w1.json.text.includes('SECRET_SCRIPT'), false)
      assert.equal(outputs.w1.json.text.includes('NAVMENU'), false)
      assert.equal(outputs.w1.json.text.includes('FOOTER_SECRET'), false)
      assert.equal(docsRequests['/good']['user-agent'], 'AcceptanceUA/1.0')
      assert.equal(docsRequests['/good'].referer, 'https://ref.example/')
      assert.equal(docsRequests['/good'].accept, 'text/html')
      assert.equal(outputs.w2.json.ok, false)
      assert.equal(outputs.w2.json.error.code, 'UNSUPPORTED_CONTENT_TYPE')
      assert.equal(outputs.w2.raw.includes('SECRET_BINARY_RAW'), false)
      assert.equal(outputs.w3.json.error.code, 'HTTP_403')
      assert.equal(outputs.w3.raw.includes('SECRET_FORBIDDEN_RAW'), false)
      assert.equal(outputs.w4.json.error.code, 'CAPTCHA_PAGE')
      assert.equal(outputs.w4.raw.includes('SECRET_CAPTCHA_RAW'), false)
      assert.equal(outputs.w5.json.error.code, 'LOGIN_WALL')
      assert.equal(outputs.w5.raw.includes('SECRET_VISITOR_RAW'), false)
      assert.match(outputs.w5.json.error.message, /stop retrying this platform/u)
      assert.equal(outputs.w6.json.error.code, 'EMPTY_CONTENT')
      assert.equal(outputs.w7.json.ok, true)
      assert.equal(outputs.w7.json.content_type, 'application/json')
      assert.deepEqual(outputs.w7.json.json, { ok: true, title: 'JSON Title', items: [1, 2, 3] })
      assert.match(outputs.w7.json.text, /JSON Title/u)
      assert.equal(proxy.requests.filter(request => request.hostname !== 'gateway.invalid').length, 7)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.records.filter(record => record.role === 'tool').length, 7)
    } finally { await closeServer(docs); await proxy.close(); await gateway.close() }
  })
})

test('web_fetch decompresses gzip/brotli responses and falls back from www to a mobile host on HTTP 403', { timeout: 120_000 }, async () => {
  await withTempWork('web-fetch-compressed-', async cwd => {
    const compressedRequests = {}
    const compressed = http.createServer((req, res) => {
      compressedRequests[req.url] = req.headers
      if (req.url === '/gz') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' })
        res.end(zlib.gzipSync('<html><body><p>gzip needle</p></body></html>'))
      } else if (req.url === '/br') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'br' })
        res.end(zlib.brotliCompressSync('<html><body><p>brotli needle</p></body></html>'))
      } else { res.writeHead(404); res.end('missing') }
    })
    const compressedPort = await listen(compressed)
    const desktop = http.createServer((_req, res) => { res.writeHead(403, { 'content-type': 'text/html' }); res.end('forbidden') })
    const desktopPort = await listen(desktop)
    const mobile = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html><body><p>mobile needle</p></body></html>') })
    const mobilePort = await listen(mobile)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('c1', 'web_fetch', { url: 'http://compressed.invalid/gz' }),
          toolCall('c2', 'web_fetch', { url: 'http://compressed.invalid/br' }),
          toolCall('c3', 'web_fetch', { url: 'http://www.mobile.invalid/page' }),
        ] }, 'tool_calls')
      : completion({ content: 'compressed-ok' }))
    const proxy = await startHttpProxy({
      'gateway.invalid': { port: gateway.port }, 'compressed.invalid': { port: compressedPort },
      'www.mobile.invalid': { port: desktopPort }, 'm.mobile.invalid': { port: mobilePort },
    })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43219/v1', '--key', SECRET, 'prompt', '验证压缩网页与移动回退'], cwd, env: agentEnv(proxy.url), timeoutMs: 40_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'compressed-ok')
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.c1.ok, true)
      assert.match(outputs.c1.text, /gzip needle/u)
      assert.match(compressedRequests['/gz']['accept-encoding'], /gzip/u)
      assert.equal(outputs.c2.ok, true)
      assert.match(outputs.c2.text, /brotli needle/u)
      assert.equal(outputs.c3.ok, true)
      assert.equal(outputs.c3.retrieval, 'mobile')
      assert.equal(outputs.c3.original_url, 'http://www.mobile.invalid/page')
      assert.match(outputs.c3.text, /mobile needle/u)
      assert.equal(outputs.c3.requested_url, 'http://www.mobile.invalid/page')
      validateTrace(parsed.trace, SECRET)
    } finally { await closeServer(compressed); await closeServer(desktop); await closeServer(mobile); await proxy.close(); await gateway.close() }
  })
})

test('web_fetch supports XML/RSS, CSV, and plain text with structured extraction', { timeout: 120_000 }, async () => {
  await withTempWork('web-fetch-types-', async cwd => {
    const server = http.createServer((req, res) => {
      const path = new URL(req.url, 'http://types.invalid').pathname
      if (path === '/feed.xml') {
        res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' })
        res.end('<rss><channel><item><title>Feed &amp; title</title><link>https://example.org/a?b=1&amp;c=2</link><description><![CDATA[<b>Feed</b> summary]]></description></item></channel></rss>')
      } else if (path === '/table.csv') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' }); res.end('name,value\nalpha,1\nbeta,2\n')
      } else if (path === '/notes.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('plain notes needle')
      } else { res.writeHead(404); res.end('not found') }
    })
    const port = await listen(server)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('x1', 'web_fetch', { url: 'http://types.invalid/feed.xml' }),
          toolCall('x2', 'web_fetch', { url: 'http://types.invalid/table.csv' }),
          toolCall('x3', 'web_fetch', { url: 'http://types.invalid/notes.txt' }),
        ] }, 'tool_calls')
      : completion({ content: 'structured-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'types.invalid': { port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43223/v1', '--key', SECRET, 'prompt', '验证结构化抓取'], cwd, env: agentEnv(proxy.url), timeoutMs: 40_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'structured-ok')
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.x1.ok, true)
      assert.equal(outputs.x1.content_type, 'application/rss+xml')
      assert.deepEqual(outputs.x1.items, [{ title: 'Feed & title', link: 'https://example.org/a?b=1&c=2', description: 'Feed summary' }])
      assert.match(outputs.x1.text, /Feed & title/u)
      assert.equal(outputs.x2.ok, true)
      assert.equal(outputs.x2.content_type, 'text/csv')
      assert.match(outputs.x2.text, /alpha,1/u)
      assert.equal(outputs.x3.ok, true)
      assert.equal(outputs.x3.text, 'plain notes needle')
    } finally { await closeServer(server); await proxy.close(); await gateway.close() }
  })
})

test('a configured source recipe handles a blocked page through an API template without site-specific code', { timeout: 120_000 }, async () => {
  await withTempWork('recipe-fallback-', async cwd => {
    const videoHits = []
    const apiHits = []
    const recipeServer = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://videos.invalid')
      if (url.pathname === '/api/view') {
        apiHits.push(url.pathname + url.search)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ data: { title: 'Sample Video Title', owner: { name: 'Sample Owner' }, desc: '本视频音频部分节选自央配版海绵宝宝，主要配音演员为陈浩、李易、孙悦斌、白涛等。' } }))
      } else {
        videoHits.push(url.pathname)
        res.writeHead(412, { 'content-type': 'text/html' }); res.end('<html>blocked</html>')
      }
    })
    const recipePort = await listen(recipeServer)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [toolCall('recipe1', 'web_fetch', { url: 'http://videos.invalid/video/BV1qt411j7fV/' })] }, 'tool_calls')
      : completion({ content: '央配版' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'videos.invalid': { port: recipePort } })
    const recipes = JSON.stringify([{
      id: 'video-view',
      hosts: ['videos.invalid'],
      urlPattern: '/video/([A-Za-z0-9]+)',
      api: 'http://videos.invalid/api/view?id={1}',
      headers: { referer: 'http://videos.invalid/' },
      fields: { '标题': 'data.title', '作者': 'data.owner.name', '简介': 'data.desc' },
    }])
    const env = agentEnv(proxy.url, { MY_DSH_RECIPES: recipes })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43219/v1', '--key', SECRET, 'prompt', '根据简介，视频中的对白音频剪自《海绵宝宝》的哪个配音版本？'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, '央配版')
      assert.deepEqual(videoHits, ['/video/BV1qt411j7fV/'])
      assert.deepEqual(apiHits, ['/api/view?id=BV1qt411j7fV'])
      const system = gateway.requests[0].body.messages.find(message => message.role === 'system').content
      assert.match(system, /ONLY the exact requested short value\(s\)/u)
      assert.match(system, /no Markdown heading, no source recap/u)
      assert.equal(system.includes('Bilibili'), false, 'no site-specific fallback rule in the resident prompt')
      const skillMessage = gateway.requests[0].body.messages.find(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('[Loaded skill: research]'))
      assert.equal(skillMessage !== undefined, true, 'research skill is injected after the user prompt for matching tasks')
      const tool = gateway.requests[1].body.messages.find(message => message.role === 'tool')
      const output = JSON.parse(tool.content)
      assert.equal(output.ok, true)
      assert.equal(output.retrieval, 'recipe:video-view')
      assert.equal(output.content_type, 'application/json')
      assert.equal(output.original_url, 'http://videos.invalid/video/BV1qt411j7fV/')
      assert.match(output.text, /标题：Sample Video Title/u)
      assert.match(output.text, /作者：Sample Owner/u)
      assert.match(output.text, /简介：.*央配版海绵宝宝/u)
      assert.equal(tool.content.length <= 8000, true)
      validateTrace(parsed.trace, SECRET)
    } finally { await closeServer(recipeServer); await proxy.close(); await gateway.close() }
  })
})

test('an oversized image attachment is omitted before sending so the initial model JSON stays under the platform 12 MiB limit', { timeout: 120_000 }, async () => {
  await withTempWork('oversize-attachment-', async cwd => {
    const big = Buffer.alloc(9_000_000)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big)
    const imageServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(big.byteLength) })
      res.end(big)
    })
    const imagePort = await listen(imageServer)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [toolCall('oversize_gate', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      : completion({ content: 'budget-safe' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'images.invalid': { port: imagePort } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43221/v1', '--key', SECRET, 'prompt', '请查看图片并回答。\n![附件 1](http://images.invalid/big.png)'], cwd, env: agentEnv(proxy.url), timeoutMs: 45_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'budget-safe')
      assert.equal(gateway.requests.length, 2)
      const firstBytes = Buffer.byteLength(gateway.requests[0].bodyText, 'utf8')
      assert.equal(firstBytes < 12 * 1024 * 1024, true, `model JSON must stay below platform 12 MiB, got ${firstBytes}`)
      assert.equal(firstBytes < 2 * 1024 * 1024, true, 'oversized image data URL should be excluded, leaving only small text')
      const user = gateway.requests[0].body.messages.find(message => message.role === 'user')
      assert.equal(Array.isArray(user.content), true)
      assert.equal(JSON.stringify(user.content).includes('data:image/'), false)
      assert.match(JSON.stringify(user.content), /未包含该图/u)
      assert.match(JSON.stringify(user.content), /9000000/u)
      assert.equal(proxy.requests.some(request => request.url.includes('images.invalid/big.png')), true, 'image was downloaded and measured before omission')
      validateTrace(parsed.trace, SECRET)
    } finally { await closeServer(imageServer); await proxy.close(); await gateway.close() }
  })
})

test('successive large read_image results are trimmed to keep every later model JSON request under the internal 11 MiB budget', { timeout: 120_000 }, async () => {
  await withTempWork('oversize-history-', async cwd => {
    const makePng = () => { const b = Buffer.alloc(7_400_000); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); return b }
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [toolCall('img_a', 'read_image', { file_path: 'a.png' })] }, 'tool_calls')
      : index === 1
        ? completion({ content: null, tool_calls: [toolCall('img_b', 'read_image', { file_path: 'b.png' })] }, 'tool_calls')
        : completion({ content: 'images-handled' }))
    // Seed the actual per-run workspace as soon as it exists and before the first response is consumed.
    const originalHandler = gateway.server.listeners('request')[0]
    gateway.server.removeAllListeners('request')
    gateway.server.on('request', (req, res) => {
      if (gateway.requests.length === 0) {
        const runName = readdirSync(join(cwd, '.my-dsh', 'runs'))[0]
        const workspace = join(cwd, '.my-dsh', 'runs', runName, 'workspace')
        writeFileSync(join(workspace, 'a.png'), makePng())
        writeFileSync(join(workspace, 'b.png'), makePng())
      }
      originalHandler(req, res)
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43222/v1', '--key', SECRET, 'prompt', '依次查看两张图片后简短回答'], cwd, env: agentEnv(proxy.url), timeoutMs: 90_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'images-handled')
      assert.equal(gateway.requests.length, 3)
      const thirdBytes = Buffer.byteLength(gateway.requests[2].bodyText, 'utf8')
      assert.equal(thirdBytes < 11 * 1024 * 1024, true, `request guard must cap body below 11 MiB, got ${thirdBytes}`)
      const serialized = JSON.stringify(gateway.requests[2].body.messages)
      assert.equal((serialized.match(/"type":"image_url"/gu) ?? []).length, 1, 'only one large image remains in history')
      assert.match(serialized, /Inline image omitted by request-size guard/u)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.raw.includes('Request-size guard omitted 1 inline image'), true)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('web_search returns a structured stop prompt after repeated failures instead of looping', { timeout: 120_000 }, async () => {
  await withTempWork('search-budget-', async cwd => {
    const gateway = await startGateway((_body, index) => index < 4
      ? completion({ content: null, tool_calls: [toolCall(`s${index}`, 'web_search', { query: `different query ${index + 1}` })] }, 'tool_calls')
      : completion({ content: '基于已有信息回答：42' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    const env = agentEnv(proxy.url)
    env.HTTPS_PROXY = 'http://127.0.0.1:1'
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43214/v1', '--key', SECRET, 'prompt', '需要搜索但搜索不可用时也要给出最佳答案'], cwd, env, timeoutMs: 60_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('基于已有信息回答：42'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 7, 'failed searches do not satisfy the gate, so the final answer is rejected twice before unverified acceptance')
      const toolMessages = gateway.requests[4].body.messages.filter(message => message.role === 'tool')
      assert.equal(toolMessages.length, 4)
      const outputs = toolMessages.map(message => JSON.parse(message.content))
      assert.equal(outputs[0].error.code, 'SEARCH_FAILED')
      assert.equal(outputs[1].error.code, 'SEARCH_FAILED')
      assert.equal(outputs[2].ok, false)
      assert.equal(outputs[2].error.code, 'SEARCH_REPEATED_FAILURE')
      assert.match(outputs[2].error.message, /stop repeating/u)
      assert.equal(outputs[3].ok, false)
      assert.equal(outputs[3].error.code, 'SEARCH_REPEATED_FAILURE')
      assert.match(outputs[3].error.message, /answer from existing evidence/iu)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.records.filter(record => record.role === 'tool' && record.name === 'web_search').length, 4)
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Search stop prompt injected to model: SEARCH_REPEATED_FAILURE')), true)
      assert.equal(gateway.requests[4].body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Search context]')), true)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
      assert.equal(summary.search_evidence_used, false)
      assert.equal(proxy.requests.length, 7)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('reader/glob/grep/read_image tools operate inside the workspace and images reach the next model turn', { timeout: 120_000 }, async () => {
  await withTempWork('readers-', async cwd => {
    const gateway = await startGateway((_body, index) => {
      if (index > 0) return completion({ content: 'readers-ok' })
      // Runner may launch the real agent in a non-empty directory; seed only
      // this run's isolated workspace to model task-provided input files.
      const runName = readdirSync(join(cwd, '.my-dsh', 'runs'))[0]
      const workspace = join(cwd, '.my-dsh', 'runs', runName, 'workspace')
      mkdirSync(join(workspace, 'sub'), { recursive: true })
      writeFileSync(join(workspace, 'notes.txt'), 'first line\nthis has the needle token\nlast line\n')
      writeFileSync(join(workspace, 'sub', 'more.txt'), 'another needle here\n')
      writeFileSync(join(workspace, 'tiny.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Yc4nL0AAAAASUVORK5CYII=', 'base64'))
      return completion({ content: null, tool_calls: [
        toolCall('r1', 'read', { file_path: 'notes.txt', offset: 2, limit: 1 }),
        toolCall('r2', 'glob', { pattern: '**/*.txt' }),
        toolCall('r3', 'grep', { pattern: 'needle', glob: '*.txt', max_results: 10 }),
        toolCall('r4', 'read_image', { file_path: 'tiny.png' }),
        toolCall('r5', 'todo_write', { todos: [{ content: 'read inputs', status: 'completed' }] }),
      ] }, 'tool_calls')
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43215/v1', '--key', SECRET, 'prompt', '检查工作区输入'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'readers-ok')
      assert.deepEqual(parsed.outputs, [])
      const messages = gateway.requests[1].body.messages
      const toolMessages = messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, expandToolResult(message)]))
      assert.equal(outputs.r1._wasPruned, undefined, 'results stay full before the fixed compaction boundary')
      assert.equal(outputs.r1.ok, true)
      assert.equal(outputs.r1.start_line, 2)
      assert.match(outputs.r1.content, /2\tthis has the needle token/u)
      assert.equal(outputs.r1.total_lines, 3)
      assert.deepEqual(outputs.r2.paths, ['notes.txt', 'sub/more.txt'])
      assert.equal(outputs.r3.matches.length, 2)
      assert.deepEqual(outputs.r3.matches.map(match => match.path).sort(), ['notes.txt', 'sub/more.txt'])
      assert.equal(outputs.r4.ok, true)
      assert.equal(outputs.r4.mime, 'image/png')
      assert.equal(outputs.r4.image, 'attached in the following message')
      assert.equal(outputs.r5.ok, true)
      assert.equal(outputs.r5.completed, 1)
      const imageMessage = messages.find(message => message.role === 'user' && Array.isArray(message.content))
      assert.equal(imageMessage !== undefined, true)
      assert.equal(imageMessage.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,')), true)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.raw.includes('iVBORw0KGgo'), false, 'trace must not contain inline base64 image data')
      assert.equal(trace.records.some(record => record.role === 'context' && /read_image/u.test(record.content)), true)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('proxy transport failure exits non-zero, writes clear stderr, and never emits hb_result', { timeout: 120_000 }, async () => {
  await withTempWork('proxy-failure-', async cwd => {
    const env = agentEnv('http://127.0.0.1:1')
    const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43216/v1', '--key', SECRET, 'prompt', 'should fail via unavailable proxy'], cwd, env, timeoutMs: 30_000 })
    assert.notEqual(result.code, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stdout.includes('<hb_result>'), false)
    assert.equal(result.stderr.includes(SECRET), false)
    assert.match(result.stderr, /MODEL_TRANSPORT_ERROR|model request failed/iu)
    assert.match(result.stderr, /proxy|ECONNREFUSED|127\.0\.0\.1:1/iu)
    const runs = existsSync(join(cwd, '.my-dsh', 'runs')) ? readdirSync(join(cwd, '.my-dsh', 'runs')) : []
    assert.equal(runs.length, 1)
    const tracePath = join(cwd, '.my-dsh', 'runs', runs[0], 'trace.jsonl')
    assert.equal(existsSync(tracePath), true)
  })
})

test('HTTPS model endpoint uses HTTPS_PROXY CONNECT and trusts the temporary CA from NODE_EXTRA_CA_CERTS', { timeout: 120_000 }, async () => {
  await withTempWork('https-model-', async cwd => {
    const fixture = tlsFixture()
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [toolCall('https1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      : completion({ content: `https-proxy-ok-${index}` }), { https: true, requireProxyHeader: false })
    const proxy = await startHttpProxy({ 'gateway.secure.invalid': { connectPort: gateway.port } })
    const env = agentEnv(proxy.url, { NODE_EXTRA_CA_CERTS: fixture.certPath })
    try {
      const result = await runAgent({ args: ['--baseurl', 'https://gateway.secure.invalid:4443/v1', '--key', SECRET, 'prompt', 'reply over https proxy'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'https-proxy-ok-1')
      assert.equal(gateway.requests.length, 2, 'the tool call and final answer requests both use HTTPS_PROXY')
      assert.equal(gateway.requests.every(request => request.headers.authorization === `Bearer ${SECRET}`), true)
      assert.equal(gateway.requests.every(request => request.body.stream === false), true)
      assert.equal(proxy.connectTargets.includes('gateway.secure.invalid:4443'), true)
      assert.equal(proxy.requests.length, 0, 'HTTPS traffic uses CONNECT rather than plain HTTP proxy requests')
      validateTrace(parsed.trace, SECRET)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('three successful web_search calls traverse HTTPS_PROXY, stay <=10 concise sources / <=8000 chars, and do not exhaust memory', { timeout: 120_000 }, async () => {
  await withTempWork('search-success-', async cwd => {
    const fixture = tlsFixture()
    const seen = []
    let redirects = 0
    const searchServer = https.createServer({ key: fixture.key, cert: fixture.cert }, (req, res) => {
      // Simulate the observed search-engine 302 hop, then serve results at the
      // redirected URL; the client must follow it through the same proxy.
      if (req.url.startsWith('/s?')) {
        redirects += 1
        res.writeHead(302, { location: `/results${req.url.slice(2)}` })
        res.end()
        return
      }
      seen.push({ host: req.headers.host, url: req.url })
      const items = Array.from({ length: 12 }, (_, index) => `<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=mock-${index}" data-mdurl="https://example.test/moouyo/${index}">Moouyo默铀 定格动画 结果${index} ${'很长标题'.repeat(60)}</a></h3><p class="res-desc"><span data-result-summary>摘要${index} ${'很长的摘要内容'.repeat(80)}</span></p></li>`).join('')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<html><head><title>Moouyo默铀 定格动画_360搜索</title><script>SEARCH_SECRET_SCRIPT</script></head><body><ul>${items}</ul></body></html>`)
    })
    const searchPort = await listen(searchServer)
    const queries = ['Moouyo默铀 定格动画', 'Moouyo默铀 高达 定格动画', '默铀 定格动画 高达']
    const gateway = await startGateway((_body, index) => index < 3
      ? completion({ content: null, tool_calls: [toolCall(`search_ok_${index}`, 'web_search', { query: queries[index] })] }, 'tool_calls')
      : completion({ content: '定格动画' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'www.so.com': { connectPort: searchPort } })
    const env = agentEnv(proxy.url, { NODE_EXTRA_CA_CERTS: fixture.certPath })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43217/v1', '--key', SECRET, 'prompt', '搜索并确认动画技法'], cwd, env, timeoutMs: 60_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, '定格动画')
      assert.equal(gateway.requests.length, 4)
      assert.equal(seen.length, 3)
      assert.equal(redirects, 3, 'each search followed one 302 through the proxy')
      assert.equal(seen.every(entry => entry.host === 'www.so.com' && entry.url.startsWith('/results?q=')), true)
      assert.equal(proxy.connectTargets.includes('www.so.com:443'), true)
      assert.equal(proxy.connectTargets.every(target => target === 'www.so.com:443'), true)
      assert.equal(proxy.requests.length, 4, 'only plain model calls appear as absolute HTTP proxy requests')
      const toolMessages = gateway.requests[3].body.messages.filter(message => message.role === 'tool')
      assert.equal(toolMessages.length, 3)
      for (const message of toolMessages) {
        assert.equal(message.content.length <= 8000, true)
        const output = JSON.parse(message.content)
        assert.equal(output.ok, true)
        assert.equal(output.engine, '360')
        assert.equal(output.sources.length <= 10, true)
        assert.equal(output.sources.length, 10)
        assert.equal(output.truncated, true)
        assert.equal(output.sources.every(source => typeof source.title === 'string' && typeof source.url === 'string' && typeof source.snippet === 'string'), true)
        assert.equal(output.sources.every(source => source.url.startsWith('https://example.test/moouyo/')), true)
        assert.equal(output.sources.every(source => source.title.includes('Moouyo默铀') && source.snippet.startsWith('摘要')), true)
        assert.equal(message.content.includes('SEARCH_SECRET_SCRIPT'), false)
        assert.equal(message.content.includes('<h3'), false)
      }
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.records.filter(record => record.role === 'tool' && record.name === 'web_search').length, 3)
      assert.equal(trace.raw.includes('SEARCH_SECRET_SCRIPT'), false)
      assert.equal(trace.raw.length < 100_000, true)
      assert.equal(proxy.connectTargets.length >= 1 && proxy.connectTargets.length <= 3, true)
    } finally { await closeServer(searchServer); await proxy.close(); await gateway.close() }
  })
})

test('pure local helpers: bounded decoders, XOR, HTML cleanup, search parsers and old-result pruning', async () => {
  const lib = await import(pathToFileURL(join(integrationDir, 'dist', 'lib.mjs')).href)
  assert.equal(lib.decodeLocal('base64_decode', 'NDI='), '42')
  assert.equal(lib.decodeLocal('hex_decode', '68656c6c6f'), 'hello')
  assert.equal(lib.decodeLocal('url_decode', 'a%20b%2Bc'), 'a b+c')
  assert.equal(lib.decodeLocal('rot13', 'Uryyb'), 'Hello')
  assert.equal(lib.decodeLocal('caesar', 'Khoor', -3), 'Hello')
  assert.equal(lib.decodeLocal('base64_encode', '42'), 'NDI=')
  assert.equal(lib.decodeLocal('hex_encode', 'hi'), '6869')
  assert.equal(lib.decodeLocal('url_encode', 'a b+c'), 'a%20b%2Bc')
  assert.equal(lib.decodeLocal('base64', 'NDI='), '42')
  assert.equal(lib.decodeLocal('hex', '6869'), 'hi')
  assert.equal(lib.decodeLocal('url', 'a%20b'), 'a b')
  const key = Buffer.from('key')
  const plain = Buffer.from('hello xor')
  const encrypted = Buffer.from(plain.map((byte, index) => byte ^ key[index % key.length]))
  assert.deepEqual(lib.decryptXor(encrypted.toString('hex'), 'key', 'hex'), { result: 'hello xor', encoding: 'utf8' })
  assert.throws(() => lib.decodeLocal('base64_decode', '***'), error => error.code === 'INVALID_BASE64')
  assert.throws(() => lib.decryptXor('x'.repeat(20000), 'key'), error => error.code === 'INPUT_TOO_LARGE')
  const readable = lib.readableHtml('<html><head><title>T</title><script>BAD</script></head><body><nav>NAV</nav><p>Hello &amp; world</p><p>' + 'x'.repeat(50) + '</p></body></html>')
  assert.equal(readable.includes('BAD'), false)
  assert.equal(readable.includes('NAV'), false)
  assert.match(readable, /T\s+Hello & world/u)
  const baiduHtml = '<h3 class="t"><a href="https://www.baidu.com/link?url=one"><!--s-text--><span>B站上的<em>定格动画</em></span></a></h3><div data-module="abstract"><span>Moouyo 的视频摘要</span></div>'
  const baidu = lib.parseBaidu(baiduHtml)
  assert.equal(baidu[0].title, 'B站上的 定格动画')
  assert.equal(baidu[0].snippet, 'Moouyo 的视频摘要')
  const bing = lib.parseBing('<ol><li class="b_algo"><h2><a href="https://example.net/b">Bing <strong>title</strong></a></h2><p>Bing snippet &amp; more.</p></li></ol>')
  assert.deepEqual(bing, [{ title: 'Bing title', url: 'https://example.net/b', snippet: 'Bing snippet & more.' }])
  const ddg = lib.parseDuckDuckGo('<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&amp;rut=z">Example</a><a class="result__snippet">Snippet <b>here</b>.</a>')
  assert.equal(ddg.length, 1, JSON.stringify(ddg))
  assert.equal(ddg[0].url, 'https://example.org/a')
  assert.equal(ddg[0].snippet, 'Snippet here .')
  const so = lib.parseSo360('<ul><li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=redirect" data-mdurl="https://weibo.com/u/123">王者<em>世界</em>包打听</a></h3><p class="res-desc"><span data-result-summary>2026-12-09 微博摘要</span></p></li></ul>')
  assert.deepEqual(so, [{ title: '王者 世界 包打听', url: 'https://weibo.com/u/123', snippet: '2026-12-09 微博摘要' }])
  const rss = '<rss><channel><item><title>Paper &amp; title</title><link>https://example.org/work?a=1&amp;b=2</link><description><![CDATA[<b>Author</b> summary]]></description></item></channel></rss>'
  assert.deepEqual(lib.parseBingRss(rss), [{ title: 'Paper & title', url: 'https://example.org/work?a=1&b=2', snippet: 'Author summary' }])
  const anthropicQuery = 'Anthropic "broad filter" pretraining data misalignment tokens'
  const bingBrandJunk = [{ title: 'Home / Anthropic', url: 'https://www.anthropic.com/', snippet: 'Anthropic is an AI safety and research company that helps build reliable AI.' }]
  assert.deepEqual(lib.rankRelevantSources(bingBrandJunk, anthropicQuery), [], 'a single brand-word match must be rejected for a long English query')
  const filteredPaper = [{ title: 'Shaping capabilities with token-level data filtering', url: 'https://arxiv.org/html/2601.21571', snippet: 'Anthropic researchers study pretraining data and misalignment with token-level filtering.' }]
  assert.equal(lib.rankRelevantSources(filteredPaper, anthropicQuery).length, 1)
  const paperQuery = 'dynamic cooperative lane changing Expert Systems with Applications Chang an University'
  assert.deepEqual(lib.rankRelevantSources([{ title: 'Expert - 搜索 词典', url: 'https://dictionary.example/expert', snippet: 'expert means a person with skill' }], paperQuery), [])
  const officialPaperList = [{ title: '2021年长安大学信息工程学院标志性科研成果-高质量论文', url: 'https://webplus.chd.edu.cn/list.htm', snippet: 'A Dynamic Cooperative Lane-changing Model for Connected and Autonomous Vehicles ... 王振 ... Expert Systems with Applications ... 长安大学' }]
  assert.equal(lib.rankRelevantSources(officialPaperList, paperQuery).length, 1)
  const imageMessages = [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(100)}` } },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${'B'.repeat(20)}` } },
  ] }]
  const strippedFirst = lib.stripLargestInlineImage(imageMessages)
  assert.equal(strippedFirst.stripped, true)
  assert.notEqual(strippedFirst.messages, imageMessages)
  assert.equal(imageMessages[0].content[0].type, 'image_url', 'input history is not mutated in place')
  assert.equal(strippedFirst.messages[0].content[0].type, 'text')
  assert.match(strippedFirst.messages[0].content[0].text, /Inline image omitted by request-size guard/u)
  assert.equal(strippedFirst.messages[0].content[1].type, 'image_url')
  const strippedSecond = lib.stripLargestInlineImage(strippedFirst.messages)
  assert.equal(strippedSecond.stripped, true, 'smaller second image can still be removed if still over budget')
  assert.equal(strippedSecond.messages[0].content[1].type, 'text')
  assert.equal(lib.stripLargestInlineImage(strippedSecond.messages).stripped, false)
  const messages = Array.from({ length: 6 }, (_, index) => ({ role: 'tool', tool_call_id: `id${index}`, content: JSON.stringify({ ok: true, content: `result-${index}` }) }))
  const files = new Map(messages.map((message, index) => [message.tool_call_id, `C:/runs/tool-results/${index}.json`]))
  const pruned = lib.pruneOldToolResults(messages, files)
  assert.notEqual(pruned, messages)
  for (const index of [0, 1]) {
    assert.equal(JSON.parse(messages[index].content).pruned, undefined, 'original messages stay untouched')
    const summary = JSON.parse(pruned[index].content)
    assert.equal(summary.pruned, true)
    assert.match(summary.summary, /result-/u)
    assert.equal(summary.full_result_path, `C:/runs/tool-results/${index}.json`)
  }
  for (const index of [2, 3, 4, 5]) assert.equal(JSON.parse(pruned[index].content).pruned, undefined)
  const searchMessages = [{ role: 'tool', tool_call_id: 's1', content: JSON.stringify({ ok: true, query: 'rare phrase', engine: '360', truncated: false, sources: [{ title: 'Top result', url: 'https://example.test', snippet: 's' }] }) }]
  const prunedSearch = lib.pruneOldToolResults(searchMessages, new Map([['s1', 'C:/runs/tool-results/0-web_search.json']]), { keepFull: 0 })
  const searchSummary = JSON.parse(prunedSearch[0].content).summary
  assert.match(searchSummary, /query="rare phrase"/u)
  assert.match(searchSummary, /engine=360/u)
  assert.match(searchSummary, /sources=1/u)
  assert.match(searchSummary, /Top result/u)
})

test('pure local helpers: JS sandbox isolation and generic codecs/compression', async () => {
  const lib = await import(pathToFileURL(join(integrationDir, 'dist', 'lib.mjs')).href)
  assert.equal(lib.runJs('return 6 * 7').value, 42)
  assert.equal(lib.runJs('return new TextDecoder().decode(new Uint8Array([228, 184, 173]))').value, '中')
  assert.equal(lib.runJs('return new TextDecoder().decode(new TextEncoder().encode("阿斌"))').value, '阿斌')
  const logged = lib.runJs('console.log("hello", 2); return { a: 1 }')
  assert.deepEqual(logged.value, { a: 1 })
  assert.deepEqual(logged.logs, ['hello 2'])
  assert.equal(lib.runJs('return utf8Decode(base32Decode(base32Encode(utf8Encode("hello world"))))').value, 'hello world')
  assert.equal(lib.runJs('return utf8Decode(base58Decode("StV1DL6CwTryKyV"))').value, 'hello world')
  assert.equal(lib.runJs('return utf8Decode(base58Decode(base58Encode(utf8Encode("hello world"))))').value, 'hello world')
  assert.equal(lib.runJs('return morseDecode(morseEncode("hello world"))').value, 'HELLO WORLD')
  assert.equal(lib.runJs('return morseDecode(".... . .-.. .-.. --- / .-- --- .-. .-.. -..")').value, 'HELLO WORLD')
  const text = 'compressed payload '.repeat(40)
  const gz = zlib.gzipSync(Buffer.from(text)).toString('base64')
  const zl = zlib.deflateSync(Buffer.from(text)).toString('base64')
  const raw = zlib.deflateRawSync(Buffer.from(text)).toString('base64')
  assert.equal(lib.runJs(`return utf8Decode(gunzip(Uint8Array.from(atob("${gz}"), c => c.charCodeAt(0))))`).value, text)
  assert.equal(lib.runJs(`return utf8Decode(unzlib(Uint8Array.from(atob("${zl}"), c => c.charCodeAt(0))))`).value, text)
  assert.equal(lib.runJs(`return utf8Decode(inflateRaw(Uint8Array.from(atob("${raw}"), c => c.charCodeAt(0))))`).value, text)
  const isolation = lib.runJs('return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof globalThis.process, typeof globalThis.require].join(",")')
  assert.equal(isolation.value, 'undefined,undefined,undefined,undefined,undefined,undefined')
  const constructorEscape = lib.runJs('try { return String(globalThis.constructor.constructor("return process")()) } catch (error) { return "blocked: " + error.message }')
  assert.match(constructorEscape.value, /^blocked:/u)
  const functionEscape = lib.runJs('try { return String(({}).constructor.constructor("return process")()) } catch (error) { return "blocked: " + error.message }')
  assert.match(functionEscape.value, /^blocked:/u)
  const importEscape = lib.runJs('return String(import("node:fs"))')
  assert.equal(importEscape.ok, false)
  assert.equal(importEscape.error.code, 'JS_EXEC_DISALLOWED')
  const templateImport = lib.runJs('return `${import("node:fs")}`')
  assert.equal(templateImport.ok, false)
  assert.equal(templateImport.error.code, 'JS_EXEC_DISALLOWED')
  const timedOut = lib.runJs('while (true) {}', { timeoutMs: 100 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.error.code, 'JS_EXEC_TIMEOUT')
  const huge = lib.runJs('return "x".repeat(20000)')
  assert.equal(huge.ok, true)
  assert.equal(huge.truncated, true)
})

test('pure local helpers: classical cipher checklist, live brute force in js_exec, and search date extraction', async () => {
  const lib = await import(pathToFileURL(join(integrationDir, 'dist', 'lib.mjs')).href)
  assert.equal(lib.CLASSICAL_CIPHER_GUIDE.length >= 8, true)
  for (const family of ['Base64/Base32/Base58/Base85/Hex/URL', 'ROT13 / Caesar', 'Vigenere', 'Morse', 'Bacon', 'Rail fence / Columnar transposition', 'Affine / Atbash', 'Single-byte / repeating-key XOR']) {
    assert.equal(lib.CIPHER_CHECKLIST.some(line => line.includes(family)), true, `missing cipher family ${family}`)
  }
  const skill = lib.getSkill('ciphers')
  assert.match(skill.content, /Bacon/u)
  assert.match(skill.content, /Rail fence/u)
  assert.match(skill.content, /Affine/u)
  assert.match(skill.content, /Base85/u)
  assert.match(skill.content, /confidence/u)
  const caesar = lib.runJs('const s="Khoor Zruog"; const out=[]; for(let k=0;k<26;k++){const t=[...s].map(c=>{const x=c.charCodeAt(0); if(x>=65&&x<=90)return String.fromCharCode(65+(x-65-k+26)%26); if(x>=97&&x<=122)return String.fromCharCode(97+(x-97-k+26)%26); return c;}).join(""); if(/hello/i.test(t)) out.push({k,t});} return out;')
  assert.equal(caesar.ok, true)
  assert.deepEqual(caesar.value, [{ k: 3, t: 'Hello World' }])
  const bacon = lib.runJs('const s="AABBBAABAAABABBABABBABBBA"; const out=[]; for(const flip of [false,true]) { let r=""; for(let i=0;i<s.length;i+=5){const g=[...s.slice(i,i+5)].map(c=>flip?(c==="A"?"B":"A"):c).join(""); const v=parseInt(g.replace(/A/g,"0").replace(/B/g,"1"),2); if(v<26) r+=String.fromCharCode(65+v);} out.push(r);} return out;')
  assert.equal(bacon.ok, true)
  assert.equal(bacon.value.some(text => /HELLO/u.test(text)), true)
  assert.equal(lib.extractDate('Published 2024-05-06 in archive'), '2024-05-06')
  assert.equal(lib.extractDate('发布时间：2024年5月6日'), '2024年5月6日')
  assert.equal(lib.extractDate('May 6, 2024 update'), 'May 6, 2024')
  assert.equal(lib.extractDate('no date here'), undefined)
})

test('pure local helpers: skill selection, tool groups, query dedupe, and data-driven recipes', async () => {
  const lib = await import(pathToFileURL(join(integrationDir, 'dist', 'lib.mjs')).href)
  assert.deepEqual(lib.selectSkills('请搜索并核对论文作者').map(skill => skill.id), ['research'])
  assert.deepEqual(lib.selectSkills('验证本地解码工具').map(skill => skill.id), ['ciphers'])
  assert.equal(lib.selectSkills('只回答 exe-ok').length, 0)
  assert.deepEqual(lib.selectInitialGroups('只回答 exe-ok', false), ['meta', 'plan', 'files'])
  assert.equal(lib.selectInitialGroups('搜索并确认', false).includes('web'), true)
  const cipherGroups = lib.selectInitialGroups('古典密码 解密', false)
  assert.equal(cipherGroups.includes('code'), true)
  assert.equal(cipherGroups.includes('web'), false, 'cipher tasks start with code/js_exec tools only, no network tools')
  assert.match(lib.getSkill('ciphers').content, /First action for any classical cipher\/encoding task: call js_exec directly/u)
  for (const prompt of ['对比这两个电影的票房', '2024年比赛冠军是谁', '统计历史数据排名', '查询公司财报和股票价格', '搜索论文第一作者', '最新的天气和地址', '查看游戏角色赛程比分', '这个版本的评测和区别']) {
    assert.equal(lib.selectSkills(prompt).some(skill => skill.id === 'research'), true, `research skill should match: ${prompt}`)
  }
  const fakeSearch = new lib.SearchClient({ request: async () => { throw new Error('offline') } })
  await assert.rejects(fakeSearch.search('alpha beta gamma'))
  await assert.rejects(fakeSearch.search('alpha beta gamma 2024'))
  await assert.rejects(fakeSearch.search('alpha beta gamma latest'))
  assert.match(fakeSearch.duplicateReason('alpha beta gamma news') ?? '', /synonym rewrite limit \(2\)/u)
  assert.match(fakeSearch.duplicateReason('alpha beta gamma') ?? '', /already searched/u)
  assert.deepEqual(lib.selectToolDefinitions(['meta', 'plan', 'files']).map(tool => tool.function.name), ['load_skill', 'todo_write', 'read', 'read_image', 'glob', 'grep', 'write_file'])
  assert.deepEqual(lib.selectToolDefinitions(['meta', 'plan', 'web']).map(tool => tool.function.name), ['load_skill', 'todo_write', 'web_search', 'web_fetch'])
  assert.deepEqual(lib.selectToolDefinitions(['meta', 'plan', 'web'], { tavily: true }).map(tool => tool.function.name), ['load_skill', 'todo_write', 'web_search', 'web_fetch', 'tavily_search', 'tavily_extract'])
  assert.equal(lib.TOOL_DEFINITIONS.length, 14)
  assert.equal(lib.querySimilarity('different query 1', 'different query 2') < 0.9, true)
  assert.equal(lib.querySimilarity('Moouyo默铀 定格动画', 'moouyo默铀   定格动画') >= 0.9, true)
  assert.equal(lib.querySimilarity('Moouyo默铀 定格动画', 'Moouyo默铀 高达 定格动画') < 0.9, true)
  const recipes = lib.parseRecipes(JSON.stringify([{ id: 'video-view', hosts: ['videos.invalid'], urlPattern: '/video/([A-Za-z0-9]+)', api: 'https://api.invalid/view?id={1}&lang={q.lang}', fields: { '标题': 'data.title', '作者': 'data.owner.name', '第一项': 'data.items[0].title' } }]))
  const url = new URL('https://videos.invalid/video/BV123/?lang=zh')
  const matched = lib.matchRecipe(url, recipes)
  assert.equal(matched.id, 'video-view')
  assert.equal(lib.expandRecipeApi(matched.api, url, matched.urlPattern), 'https://api.invalid/view?id=BV123&lang=zh')
  assert.equal(lib.getJsonPath({ data: { items: [{ title: 'first' }] } }, 'data.items[0].title'), 'first')
  assert.equal(lib.extractRecipeText({ data: { title: 'T', owner: { name: 'N' }, items: [{ title: 'I' }] } }, matched), '标题：T\n作者：N\n第一项：I')
  assert.throws(() => lib.parseRecipes('{"not":"array"}'), /JSON array/u)
  assert.throws(() => lib.parseRecipes('[{"id":"a","api":"https://x"},{"id":"a","api":"https://y"}]'), /duplicate recipe id/u)
})

test('pure local helpers: deadline resolution defaults to the 180s platform limit with a safety margin and fallback answers are explicit', async () => {
  const lib = await import(pathToFileURL(join(integrationDir, 'dist', 'lib.mjs')).href)
  const startedAt = 1_800_000_000_000
  const defaultDeadline = lib.resolveTaskDeadline(startedAt, {}, {})
  assert.equal(defaultDeadline.taskLimitMs, 180_000)
  assert.equal(defaultDeadline.safetyMarginMs, 5_000)
  assert.equal(defaultDeadline.effectiveBudgetMs, 175_000)
  assert.equal(defaultDeadline.hardDeadlineAt, startedAt + 175_000)
  assert.equal(defaultDeadline.source, 'platform_default_180s')
  assert.equal(defaultDeadline.remindersEnabled, true)
  const platformRemaining = lib.resolveTaskDeadline(startedAt, {}, { MY_DSH_REMAINING_MS: '42000' })
  assert.equal(platformRemaining.remindersEnabled, true)
  assert.equal(platformRemaining.taskLimitMs, 42_000)
  assert.equal(platformRemaining.safetyMarginMs, 5_000)
  assert.equal(platformRemaining.hardDeadlineAt, startedAt + 37_000)
  assert.equal(platformRemaining.source, 'platform_remaining')
  const benchRemaining = lib.resolveTaskDeadline(startedAt, {}, { HARNESS_BENCH_REMAINING_MS: '20000' })
  assert.equal(benchRemaining.taskLimitMs, 20_000)
  assert.equal(benchRemaining.safetyMarginMs, 4_000)
  assert.equal(benchRemaining.source, 'platform_remaining')
  const absoluteDeadline = lib.resolveTaskDeadline(startedAt, {}, { MY_DSH_DEADLINE_AT: String(startedAt + 30_000) })
  assert.equal(absoluteDeadline.taskLimitMs, 30_000)
  assert.equal(absoluteDeadline.source, 'deadline_at')
  const shortOverride = lib.resolveTaskDeadline(startedAt, {}, { MY_DSH_TIME_LIMIT_MS: '12000', MY_DSH_SAFETY_MARGIN_MS: '1000' })
  assert.equal(shortOverride.taskLimitMs, 12_000)
  assert.equal(shortOverride.safetyMarginMs, 1_000)
  assert.equal(shortOverride.effectiveBudgetMs, 11_000)
  assert.equal(shortOverride.source, 'env_time_limit')
  const clampedMargin = lib.resolveTaskDeadline(startedAt, {}, { MY_DSH_TIME_LIMIT_MS: '3000', MY_DSH_SAFETY_MARGIN_MS: '2000' })
  assert.equal(clampedMargin.safetyMarginMs, 600, 'safety margin is capped at 20% of the task limit')
  assert.equal(clampedMargin.effectiveBudgetMs, 2_400)
  const fallback = lib.buildFallbackAnswer('模型网关超时', ['搜索“示例”得到 2 条结果'], '')
  assert.match(fallback, /未完成原因：模型网关超时/u)
  assert.match(fallback, /已检索到的部分信息/u)
  assert.match(fallback, /搜索“示例”得到 2 条结果/u)
  const noEvidence = lib.buildFallbackAnswer('任务总时限到期', [], '')
  assert.match(noEvidence, /未完成原因：任务总时限到期/u)
  assert.match(noEvidence, /尚未成功完成检索/u)
})

test('js_exec runs in-process pure JavaScript with codecs/compression and exposes no file, network, process, or environment access', { timeout: 120_000 }, async () => {
  await withTempWork('js-exec-', async cwd => {
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('j1', 'js_exec', { code: 'return utf8Decode(base32Decode("NBSWY3DP"))' }),
          toolCall('j2', 'js_exec', { code: 'return [typeof process, typeof require, typeof fetch, typeof globalThis.process, typeof globalThis.require].join(",")' }),
          toolCall('j3', 'js_exec', { code: 'return String(import("node:fs"))' }),
          toolCall('j4', 'js_exec', { code: 'while (true) {}', timeout_ms: 100 }),
        ] }, 'tool_calls')
      : completion({ content: 'js-exec-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43224/v1', '--key', SECRET, 'prompt', '解码并验证沙箱'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'js-exec-ok')
      assert.equal(gateway.requests[0].body.tools.some(tool => tool.function.name === 'js_exec'), true)
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.j1.ok, true)
      assert.equal(outputs.j1.value, 'hello')
      assert.equal(outputs.j2.ok, true)
      assert.equal(outputs.j2.value, 'undefined,undefined,undefined,undefined,undefined')
      assert.equal(outputs.j3.ok, false)
      assert.equal(outputs.j3.error.code, 'JS_EXEC_DISALLOWED')
      assert.equal(outputs.j4.ok, false)
      assert.equal(outputs.j4.error.code, 'JS_EXEC_TIMEOUT')
      const trace = validateTrace(parsed.trace, SECRET)
      const toolRecords = trace.records.filter(record => record.role === 'tool')
      assert.deepEqual(toolRecords.map(record => record.name), ['js_exec', 'js_exec', 'js_exec', 'js_exec'])
      assert.deepEqual(toolRecords.map(record => JSON.parse(record.result).error?.code), [undefined, undefined, 'JS_EXEC_DISALLOWED', 'JS_EXEC_TIMEOUT'])
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('web_fetch circuit-breaks a host after two consecutive failures and rejects later fetches at the tool layer', { timeout: 120_000 }, async () => {
  await withTempWork('host-breaker-', async cwd => {
    let hits = 0
    const server = http.createServer((_req, res) => { hits += 1; res.writeHead(403, { 'content-type': 'text/html' }); res.end('blocked') })
    const port = await listen(server)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('f1', 'web_fetch', { url: 'http://blocked.invalid/a' }),
          toolCall('f2', 'web_fetch', { url: 'http://blocked.invalid/b' }),
          toolCall('f3', 'web_fetch', { url: 'http://blocked.invalid/c' }),
        ] }, 'tool_calls')
      : completion({ content: 'circuit-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'blocked.invalid': { port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43225/v1', '--key', SECRET, 'prompt', '验证网页抓取'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('circuit-ok'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 4)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.f1.ok, false)
      assert.equal(outputs.f1.error.code, 'HTTP_403')
      assert.equal(outputs.f2.ok, false)
      assert.equal(outputs.f2.error.code, 'HTTP_403')
      assert.equal(outputs.f3.ok, false)
      assert.equal(outputs.f3.error.code, 'HOST_CIRCUIT_OPEN')
      assert.match(outputs.f3.error.message, /skip this host/u)
      assert.equal(hits, 2, '403 is blocked immediately without retry; the third fetch is rejected without touching the network')
      assert.equal(proxy.requests.filter(request => request.hostname === 'blocked.invalid').length, 2)
    } finally { await closeServer(server); await proxy.close(); await gateway.close() }
  })
})

test('web_fetch rejects repeating a successfully fetched URL without touching the network again', { timeout: 120_000 }, async () => {
  await withTempWork('duplicate-fetch-', async cwd => {
    let hits = 0
    const server = http.createServer((_req, res) => {
      hits += 1
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><p>unique page body</p></body></html>')
    })
    const port = await listen(server)
    const gateway = await startGateway((_body, index) => index === 0
      ? completion({ content: null, tool_calls: [
          toolCall('u1', 'web_fetch', { url: 'http://repeat.invalid/page' }),
          toolCall('u2', 'web_fetch', { url: 'http://repeat.invalid/page' }),
        ] }, 'tool_calls')
      : completion({ content: 'duplicate-fetch-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'repeat.invalid': { port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43229/v1', '--key', SECRET, 'prompt', '验证重复抓取'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'duplicate-fetch-ok')
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.u1.ok, true)
      assert.equal(outputs.u2.ok, false)
      assert.equal(outputs.u2.error.code, 'DUPLICATE_FETCH')
      assert.equal(hits, 1, 'the second identical URL fetch is rejected before any network read')
    } finally { await closeServer(server); await proxy.close(); await gateway.close() }
  })
})

test('duplicate or near-identical web_search queries are rejected before spending search budget', { timeout: 120_000 }, async () => {
  await withTempWork('search-dedupe-', async cwd => {
    const gateway = await startGateway((_body, index) => index < 5
      ? completion({ content: null, tool_calls: [toolCall(`d${index}`, 'web_search', { query: ['alpha unique 1', 'alpha unique 1', 'beta unique 2', 'gamma unique 3', 'delta unique 4'][index] })] }, 'tool_calls')
      : completion({ content: 'dedupe-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    const env = agentEnv(proxy.url)
    env.HTTPS_PROXY = 'http://127.0.0.1:1'
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43226/v1', '--key', SECRET, 'prompt', '需要搜索但搜索不可用时也要给出最佳答案'], cwd, env, timeoutMs: 60_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('dedupe-ok'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 8)
      const toolMessages = gateway.requests[5].body.messages.filter(message => message.role === 'tool')
      const outputs = toolMessages.map(message => expandToolResult(message))
      assert.equal(outputs[0].error.code, 'SEARCH_FAILED')
      assert.equal(outputs[1].error.code, 'DUPLICATE_QUERY')
      assert.match(outputs[1].error.message, /change the search strategy/u)
      assert.equal(outputs[2].error.code, 'SEARCH_FAILED', 'a duplicate rejection must not consume the 3-attempt search budget')
      assert.equal(outputs[3].error.code, 'SEARCH_REPEATED_FAILURE')
      assert.equal(outputs[4].error.code, 'SEARCH_REPEATED_FAILURE')
      const trace = validateTrace(parsed.trace, SECRET)
      const searchRecords = trace.records.filter(record => record.role === 'tool' && record.name === 'web_search')
      assert.equal(searchRecords.length, 5)
      assert.equal(JSON.parse(searchRecords[1].result).error.code, 'DUPLICATE_QUERY')
      assert.equal(searchRecords[1].arguments.query, 'alpha unique 1')
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('message history is never mutated mid-task; compaction happens once at a fixed boundary and trace turns advance', { timeout: 120_000 }, async () => {
  await withTempWork('kv-stability-', async cwd => {
    const totalToolRounds = 7
    const gateway = await startGateway((_body, index) => index < totalToolRounds
      ? completion({ content: null, tool_calls: [toolCall(`t${index}`, 'glob', { pattern: '**/*' })] }, 'tool_calls')
      : completion({ content: 'stable-ok' }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43227/v1', '--key', SECRET, 'prompt', '循环处理任务'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'stable-ok')
      assert.equal(gateway.requests.length, totalToolRounds + 1)
      const bodies = gateway.requests.map(request => request.body)
      for (let index = 1; index < 5; index += 1) {
        assert.deepEqual(bodies[index].messages.slice(0, bodies[index - 1].messages.length), bodies[index - 1].messages, `request ${index} keeps the previous prefix byte-identical`)
      }
      const boundary = bodies[5].messages
      const pruned = boundary.filter(message => message.role === 'tool' && typeof message.content === 'string' && message.content.startsWith('{"pruned":true'))
      assert.equal(pruned.length, 1, 'one-time compaction at the round boundary summarizes only results older than the kept window')
      assert.match(pruned[0].content, /000-glob\.json/u)
      assert.match(pruned[0].content, /full_result_path/u)
      assert.deepEqual(bodies[6].messages.slice(0, bodies[5].messages.length), bodies[5].messages, 'no mid-history rewrite after the boundary')
      assert.deepEqual(bodies[7].messages.slice(0, bodies[6].messages.length), bodies[6].messages, 'no mid-history rewrite in the final turn')
      assert.equal(bodies[7].messages.filter(message => message.role === 'tool' && message.content.startsWith('{"pruned":true')).length, 1)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.deepEqual(trace.records.filter(record => record.role === 'tool').map(record => record.turn), [1, 2, 3, 4, 5, 6, 7])
      assert.equal(trace.records.some(record => record.role === 'context' && /History compacted at a fixed boundary/u.test(record.content)), true)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('reserved state paths are rejected at the tool layer for read/glob/grep/write_file', { timeout: 120_000 }, async () => {
  await withTempWork('path-security-', async cwd => {
    const gateway = await startGateway((_body, index) => {
      if (index > 0) return completion({ content: 'paths-ok' })
      const runName = readdirSync(join(cwd, '.my-dsh', 'runs'))[0]
      const workspace = join(cwd, '.my-dsh', 'runs', runName, 'workspace')
      writeFileSync(join(workspace, 'inside.txt'), 'allowed content\n')
      return completion({ content: null, tool_calls: [
        toolCall('p1', 'read', { file_path: '../tool-results/000-read.json' }),
        toolCall('p2', 'read', { file_path: '../trace.jsonl' }),
        toolCall('p3', 'glob', { pattern: '**/*', path: '../tool-results' }),
        toolCall('p4', 'grep', { pattern: 'x', path: '../attachments' }),
        toolCall('p5', 'write_file', { path: '../escape.txt', content: 'x' }),
        toolCall('p6', 'write_file', { path: '.my-dsh/escape.txt', content: 'x' }),
        toolCall('p7', 'read', { file_path: 'inside.txt' }),
      ] }, 'tool_calls')
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43228/v1', '--key', SECRET, 'prompt', '检查工作区文件'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'paths-ok')
      const toolMessages = gateway.requests[1].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
        assert.equal(outputs[id].ok, false, id)
        assert.equal(outputs[id].error.code, 'PATH_NOT_ALLOWED', id)
      }
      assert.equal(outputs.p7.ok, true)
      assert.match(outputs.p7.content, /allowed content/u)
      const runName = readdirSync(join(cwd, '.my-dsh', 'runs'))[0]
      assert.equal(existsSync(join(cwd, '.my-dsh', 'runs', runName, 'escape.txt')), false)
      assert.equal(existsSync(join(cwd, '.my-dsh', 'runs', runName, 'workspace', '.my-dsh')), false)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('tools and skills are exposed progressively: load_skill enables its tool group for the next model turn', { timeout: 120_000 }, async () => {
  await withTempWork('progressive-', async cwd => {
    const gateway = await startGateway((body, index) => {
      if (index === 0) {
        assert.equal(body.tools.some(tool => ['js_exec', 'decode', 'decrypt', 'web_search', 'web_fetch'].includes(tool.function.name)), false, 'unmatched groups stay unloaded initially')
        return completion({ content: null, tool_calls: [toolCall('skill1', 'load_skill', { name: 'ciphers' })] }, 'tool_calls')
      }
      if (index === 1) {
        assert.equal(body.tools.some(tool => tool.function.name === 'js_exec'), true, 'load_skill activates the code group on the next turn')
        return completion({ content: null, tool_calls: [toolCall('calc1', 'js_exec', { code: 'return 40 + 2' })] }, 'tool_calls')
      }
      return completion({ content: 'progressive-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43229/v1', '--key', SECRET, 'prompt', '开始任务'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'progressive-ok')
      const toolMessages = gateway.requests[2].body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.skill1.ok, true)
      assert.equal(outputs.skill1.skill, 'ciphers')
      assert.deepEqual(outputs.skill1.groups, ['code'])
      assert.match(outputs.skill1.content, /# Ciphers and encodings skill/u)
      assert.equal(outputs.calc1.ok, true)
      assert.equal(outputs.calc1.value, 42)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.deepEqual(trace.records.filter(record => record.role === 'tool').map(record => record.turn), [1, 2])
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('time pressure is injected as model context, tools stay available, and the model decides when to answer', { timeout: 120_000 }, async () => {
  await withTempWork('deadline-final-', async cwd => {
    writeFileSync(join(cwd, 'unrelated-repo-file.txt'), 'must never be visible to model tools')
    const gateway = await startGateway(async (body, index) => {
      await sleep(900)
      assert.equal(Array.isArray(body.tools), true, 'tools are never forcibly removed from the model')
      assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Time context]')), true, 'remaining time is injected as context')
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('iso1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      return completion({ content: 'context-driven-final-answer' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    const env = { ...agentEnv(proxy.url), MY_DSH_DEADLINE_MS: '12000' }
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43218/v1', '--key', SECRET, 'prompt', '检查工作区后在时间预算内直接回答'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'context-driven-final-answer')
      const firstTool = gateway.requests[1].body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'iso1')
      const globOutput = JSON.parse(firstTool.content)
      assert.equal(globOutput.count, 0)
      assert.deepEqual(globOutput.paths, [])
      assert.equal(firstTool.content.includes('unrelated-repo-file.txt'), false)
      assert.equal(gateway.requests.length, 2)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Time context injected to model')), true)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'model_final')
      assert.deepEqual(summary.time_reminders_injected, [10_000])
      assert.equal(trace.records.at(-1).role, 'assistant')
      assert.equal(trace.records.at(-1).content, 'context-driven-final-answer')
      assert.equal(trace.raw.includes('unrelated-repo-file.txt'), false)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('a transient HTTP 503 from the model gateway is retried with backoff and the answer succeeds', { timeout: 120_000 }, async () => {
  await withTempWork('model-503-retry-', async cwd => {
    const gateway = await startGateway((_body, index) => {
      if (index < 2) return { status: 503, body: { error: { message: 'temporarily unavailable' } } }
      if (index === 2) return completion({ content: null, tool_calls: [toolCall('r1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      return completion({ content: 'retry-503-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43230/v1', '--key', SECRET, 'prompt', '回答 retry-503-ok'], cwd, env: agentEnv(proxy.url), timeoutMs: 40_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'retry-503-ok')
      assert.equal(gateway.requests.length, 4, 'two 503 responses are retried, then a tool call and final answer succeed')
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('persistent HTTP 503 degrades to a fallback answer with exit 0 instead of failing the task', { timeout: 120_000 }, async () => {
  await withTempWork('model-503-fallback-', async cwd => {
    const gateway = await startGateway(() => ({ status: 503, body: { error: { message: 'service unavailable' } } }))
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43231/v1', '--key', SECRET, 'prompt', '在网关不可用时也提交答案'], cwd, env: agentEnv(proxy.url), timeoutMs: 40_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.match(parsed.answer, /未完成原因/u)
      assert.match(parsed.answer, /HTTP 5xx\/429/u)
      assert.equal(gateway.requests.length, 4, 'initial request plus three retries before degrading')
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'gateway_unavailable_fallback')
      assert.equal(summary.settlement_wait_ms >= 2_000, true, 'fallback submission waits for platform token settlement')
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Fallback answer source=gateway_unavailable_fallback; waited')), true)
      assert.equal(trace.records.at(-1).content, parsed.answer)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('a slow model response that crosses the advisory deadline is awaited to completion and its usage is preserved', { timeout: 120_000 }, async () => {
  await withTempWork('slow-model-', async cwd => {
    const gateway = await startGateway(async (body, index) => {
      assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Time context]')), true)
      if (index === 0) {
        await sleep(4_500)
        return completion({ content: null, tool_calls: [toolCall('slow1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      }
      return completion({ content: 'slow-response-used' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    const env = { ...agentEnv(proxy.url), MY_DSH_REMAINING_MS: '3000' }
    const started = Date.now()
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43226/v1', '--key', SECRET, 'prompt', '回答 slow-response-used'], cwd, env, timeoutMs: 30_000 })
      const elapsed = Date.now() - started
      assert.equal(result.code, 0, result.stderr)
      assert.equal(elapsed >= 4_500, true, `agent must wait for the complete model response, took ${elapsed}ms`)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'slow-response-used')
      assert.equal(gateway.requests.length, 2, 'the slow in-flight model request is not aborted, then the tool-enabled follow-up completes')
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'model_final')
      assert.equal(summary.model_usage_total_tokens, 240, 'usage from the completed requests is preserved')
      assert.equal(summary.deadline_source, 'platform_remaining')
      assert.equal(trace.records.at(-1).content, 'slow-response-used')
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('a slow web_fetch is bounded by the tool time budget and returns a timeout error quickly instead of waiting 21s', { timeout: 120_000 }, async () => {
  await withTempWork('slow-tool-', async cwd => {
    let hits = 0
    const slowServer = http.createServer((_req, res) => {
      hits += 1
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body><h1>slow page</h1><p>fetched content</p></body></html>')
      }, 5_000)
    })
    const slowPort = await listen(slowServer)
    const gateway = await startGateway((body, index) => {
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('slow_fetch', 'web_fetch', { url: 'http://slow.invalid/page' })] }, 'tool_calls')
      const toolMessage = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'slow_fetch')
      const toolOutput = JSON.parse(toolMessage.content)
      assert.equal(toolOutput.ok, false, 'the slow fetch returns a structured timeout error')
      assert.equal(toolOutput.error.code, 'HTTP_TIMEOUT')
      return completion({ content: 'tool-timeout-handled' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'slow.invalid': { port: slowPort } })
    const env = { ...agentEnv(proxy.url), MY_DSH_REMAINING_MS: '4000' }
    const started = Date.now()
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43227/v1', '--key', SECRET, 'prompt', '抓取并总结该网页'], cwd, env, timeoutMs: 30_000 })
      const elapsed = Date.now() - started
      assert.equal(result.code, 0, result.stderr)
      assert.equal(elapsed < 4_000, true, `bounded web_fetch must fail quickly, took ${elapsed}ms`)
      assert.equal(hits, 1, 'timeouts are not retried')
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('tool-timeout-handled'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 2, 'the model gets the timeout result and answers')
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.tool_calls_used, 1)
      assert.equal(summary.valid_search_calls, 0)
      assert.equal(trace.records.at(-1).content, parsed.answer)
    } finally { await proxy.close(); await gateway.close(); await closeServer(slowServer) }
  })
})

test('web_fetch 5xx uses a bounded backoff retry (not immediate) and records the retry count', { timeout: 120_000 }, async () => {
  await withTempWork('fetch-502-backoff-', async cwd => {
    let hits = 0
    const server = http.createServer((_req, res) => { hits += 1; res.writeHead(502, { 'content-type': 'text/html' }); res.end('bad gateway') })
    const port = await listen(server)
    const gateway = await startGateway((body, index) => {
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('f502', 'web_fetch', { url: 'http://badgateway.invalid/a' })] }, 'tool_calls')
      const toolMessage = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'f502')
      const output = JSON.parse(toolMessage.content)
      assert.equal(output.ok, false)
      assert.equal(output.error.code, 'HTTP_502')
      return completion({ content: '502-handled' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'badgateway.invalid': { port } })
    const started = Date.now()
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43232/v1', '--key', SECRET, 'prompt', '抓取网页验证 502 退避'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      const elapsed = Date.now() - started
      assert.equal(result.code, 0, result.stderr)
      assert.equal(hits, 2, 'one bounded retry after backoff')
      assert.equal(elapsed >= 300, true, 'the retry waits for backoff instead of firing immediately')
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('502-handled'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 4)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
    } finally { await closeServer(server); await proxy.close(); await gateway.close() }
  })
})

test('empty model responses reset after tool progress and only consecutive empties trigger fallback', { timeout: 120_000 }, async () => {
  await withTempWork('empty-reset-', async cwd => {
    const gateway = await startGateway((_body, index) => {
      if (index === 0) return completion({ content: '' })
      if (index === 1) return completion({ content: null, tool_calls: [toolCall('p1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      if (index === 2) return completion({ content: '' })
      return completion({ content: 'recovered-after-empty' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43233/v1', '--key', SECRET, 'prompt', '验证空响应恢复'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'recovered-after-empty')
      assert.equal(gateway.requests.length, 4)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'model_final')
      assert.equal(summary.empty_responses, 2)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('exhausted js_exec budget is removed from the next request and announced as context', { timeout: 120_000 }, async () => {
  await withTempWork('js-budget-remove-', async cwd => {
    const gateway = await startGateway((body, index) => {
      if (index === 0) return completion({ content: null, tool_calls: Array.from({ length: 16 }, (_v, i) => toolCall(`j${i}`, 'js_exec', { code: `return ${i}` })) }, 'tool_calls')
      assert.equal(body.tools.some(tool => tool.function.name === 'js_exec'), false, 'js_exec is no longer offered after 16 calls')
      assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Tool budget] js_exec budget')), true)
      return completion({ content: 'budget-removed-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43234/v1', '--key', SECRET, 'prompt', '解码并验证预算'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      assert.equal(parseHbResult(result.stdout).answer, 'budget-removed-ok')
      const trace = validateTrace(parseHbResult(result.stdout).trace, SECRET)
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Tool budget exhausted: js_exec')), true)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('tavily_search and tavily_extract use the configured endpoint while legacy web tools stay exposed', { timeout: 120_000 }, async () => {
  await withTempWork('tavily-configured-', async cwd => {
    const tavilyKey = 'tvly-local-test-key-4b7c'
    const tavilyRequests = []
    const tavily = http.createServer((req, res) => {
      void (async () => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        tavilyRequests.push({ url: req.url, headers: req.headers, body })
        res.setHeader('content-type', 'application/json')
        if (req.url === '/search') {
          res.end(JSON.stringify({
            query: body.query,
            answer: 'short synthesized answer',
            response_time: 0.4,
            results: [
              { title: 'Result A', url: 'https://example.com/a', content: 'Alpha content', published_date: '2024-05-06', score: 0.9 },
              { title: 'Result B', url: 'https://example.com/b', content: 'Beta content' },
            ],
          }))
          return
        }
        if (req.url === '/extract') {
          res.end(JSON.stringify({
            results: body.urls.map((url, index) => ({
              url,
              raw_content: index === 0 ? 'Extracted body text '.repeat(20) : 'garbled \uFFFD\uFFFD\uFFFD\uFFFD data',
            })),
            failed_results: [{ url: 'https://example.com/fail', error: 'blocked' }],
            response_time: 0.3,
          }))
          return
        }
        res.statusCode = 404
        res.end('{}')
      })()
    })
    const tavilyPort = await listen(tavily)
    const gateway = await startGateway((body, index) => {
      if (index === 0) {
        const names = body.tools.map(tool => tool.function.name)
        assert.equal(names.includes('tavily_search'), true, 'tavily_search is exposed when configured')
        assert.equal(names.includes('tavily_extract'), true, 'tavily_extract is exposed when configured')
        assert.equal(names.includes('web_search'), true, 'legacy web_search stays available')
        assert.equal(names.includes('web_fetch'), true, 'legacy web_fetch stays available')
        assert.match(body.messages[0].content, /6 tavily_search calls, 6 tavily_extract calls/u)
        return completion({ content: null, tool_calls: [
          toolCall('tav1', 'tavily_search', { query: 'alpha beta', max_results: 2, search_depth: 'advanced', include_answer: true }),
          toolCall('tav2', 'tavily_extract', { urls: ['https://example.com/a', 'https://example.com/bad'] }),
        ] }, 'tool_calls')
      }
      const toolMessages = body.messages.filter(message => message.role === 'tool')
      const outputs = Object.fromEntries(toolMessages.map(message => [message.tool_call_id, JSON.parse(message.content)]))
      assert.equal(outputs.tav1.ok, true)
      assert.equal(outputs.tav1.provider, 'tavily')
      assert.equal(outputs.tav1.sources.length, 2)
      assert.equal(outputs.tav1.sources[0].engine, 'tavily')
      assert.equal(outputs.tav1.sources[0].date, '2024-05-06')
      assert.equal(outputs.tav1.answer, 'short synthesized answer')
      assert.equal(outputs.tav2.ok, true)
      assert.equal(outputs.tav2.results[0].content.startsWith('Extracted body text'), true)
      assert.equal(outputs.tav2.results[0].encoding_warning, undefined)
      assert.match(outputs.tav2.results[1].encoding_warning, /garbled/u)
      assert.equal(outputs.tav2.failed_results[0].error, 'blocked')
      return completion({ content: 'tavily-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'tavily.invalid': { port: tavilyPort } })
    try {
      const env = agentEnv(proxy.url, { TAVILY_API_KEY: tavilyKey, MY_DSH_TAVILY_BASE_URL: 'http://tavily.invalid' })
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43235/v1', '--key', SECRET, 'prompt', '请搜索并抽取 alpha beta 的资料'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'tavily-ok')
      assert.equal(result.stdout.includes(tavilyKey), false, 'stdout must not contain the Tavily key')
      assert.equal(result.stderr.includes(tavilyKey), false, 'stderr must not contain the Tavily key')
      const trace = validateTrace(parsed.trace, SECRET)
      assert.equal(trace.raw.includes(tavilyKey), false, 'trace must not contain the Tavily key')
      assert.equal(tavilyRequests.length, 2)
      const searchRequest = tavilyRequests.find(request => request.url === '/search')
      assert.equal(searchRequest.headers.authorization, `Bearer ${tavilyKey}`)
      assert.equal(searchRequest.body.query, 'alpha beta')
      assert.equal(searchRequest.body.max_results, 2)
      assert.equal(searchRequest.body.search_depth, 'advanced')
      assert.equal(searchRequest.body.include_answer, true)
      const extractRequest = tavilyRequests.find(request => request.url === '/extract')
      assert.equal(extractRequest.headers.authorization, `Bearer ${tavilyKey}`)
      assert.deepEqual(extractRequest.body.urls, ['https://example.com/a', 'https://example.com/bad'])
    } finally { await proxy.close(); await gateway.close(); await closeServer(tavily) }
  })
})

test('tavily_search rejects duplicate queries and is removed after its soft budget', { timeout: 120_000 }, async () => {
  await withTempWork('tavily-budget-', async cwd => {
    const tavily = http.createServer((req, res) => {
      void (async () => {
        for await (const _chunk of req) { /* drain request body */ }
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ results: [{ title: 'R', url: 'https://example.com/r', content: 'snippet' }], response_time: 0.1 }))
      })()
    })
    const tavilyPort = await listen(tavily)
    const queries = ['alpha one', 'alpha one', 'beta two', 'gamma three', 'delta four', 'epsilon five', 'zeta six']
    const gateway = await startGateway((body, index) => {
      if (index === 0) return completion({ content: null, tool_calls: queries.map((query, i) => toolCall(`t${i}`, 'tavily_search', { query })) }, 'tool_calls')
      const toolMessages = body.messages.filter(message => message.role === 'tool')
      const duplicate = toolMessages.find(message => message.tool_call_id === 't1')
      assert.equal(JSON.parse(duplicate.content).error.code, 'DUPLICATE_QUERY')
      assert.equal(toolMessages.filter(message => message.tool_call_id !== 't1' && JSON.parse(message.content).ok === true).length, 6)
      assert.equal(body.tools.some(tool => tool.function.name === 'tavily_search'), false, 'tavily_search is no longer offered after 6 executed calls')
      assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Tool budget] tavily_search budget')), true)
      return completion({ content: 'tavily-budget-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'tavily.invalid': { port: tavilyPort } })
    try {
      const env = agentEnv(proxy.url, { TAVILY_API_KEY: 'tvly-budget-test', MY_DSH_TAVILY_BASE_URL: 'http://tavily.invalid' })
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43238/v1', '--key', SECRET, 'prompt', '请搜索多个不同关键词的资料'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      assert.equal(parseHbResult(result.stdout).answer, 'tavily-budget-ok')
      const trace = validateTrace(parseHbResult(result.stdout).trace, SECRET)
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Tool budget exhausted: tavily_search')), true)
    } finally { await proxy.close(); await gateway.close(); await closeServer(tavily) }
  })
})

test('tavily tools stay hidden without an API key while legacy web tools remain available', { timeout: 120_000 }, async () => {
  await withTempWork('tavily-unconfigured-', async cwd => {
    const webServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><h1>legacy web</h1><p>legacy fetch content</p></body></html>')
    })
    const webPort = await listen(webServer)
    const gateway = await startGateway((body, index) => {
      const names = body.tools.map(tool => tool.function.name).sort()
      assert.deepEqual(names, ['load_skill', 'todo_write', 'web_search', 'web_fetch'].sort())
      assert.equal(names.includes('tavily_search'), false)
      assert.equal(names.includes('tavily_extract'), false)
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('legacy1', 'web_fetch', { url: 'http://example.invalid/page' })] }, 'tool_calls')
      const toolMessage = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'legacy1')
      assert.equal(JSON.parse(toolMessage.content).ok, true)
      return completion({ content: 'legacy-web-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'example.invalid': { port: webPort } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43236/v1', '--key', SECRET, 'prompt', '请搜索并确认网页资料'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      assert.equal(parseHbResult(result.stdout).answer, 'legacy-web-ok')
      assert.equal(gateway.requests.length, 2)
    } finally { await proxy.close(); await gateway.close(); await closeServer(webServer) }
  })
})

test('tavily requests honor the configured timeout and return a structured timeout error', { timeout: 120_000 }, async () => {
  await withTempWork('tavily-timeout-', async cwd => {
    const tavily = http.createServer((_req, res) => {
      void (async () => {
        await sleep(3000)
        if (!res.destroyed) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ results: [] })) }
      })()
    })
    const tavilyPort = await listen(tavily)
    const gateway = await startGateway((body, index) => {
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('tav1', 'tavily_search', { query: 'slow query' })] }, 'tool_calls')
      const toolMessage = body.messages.find(message => message.role === 'tool')
      const parsed = JSON.parse(toolMessage.content)
      assert.equal(parsed.ok, false)
      assert.equal(parsed.error.code, 'TAVILY_TIMEOUT')
      return completion({ content: 'timeout-handled' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'tavily.invalid': { port: tavilyPort } })
    try {
      const env = agentEnv(proxy.url, { TAVILY_API_KEY: 'tvly-timeout-test', MY_DSH_TAVILY_BASE_URL: 'http://tavily.invalid', MY_DSH_TAVILY_TIMEOUT_MS: '600' })
      const started = Date.now()
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43237/v1', '--key', SECRET, 'prompt', '请搜索慢响应页面'], cwd, env, timeoutMs: 30_000 })
      const elapsed = Date.now() - started
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('timeout-handled'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 4)
      assert.equal(elapsed < 3000, true, `Tavily timeout should cut off the 3s response, elapsed=${elapsed}`)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
    } finally { await proxy.close(); await gateway.close(); await closeServer(tavily) }
  })
})

test('meta tools and failed/empty/duplicate/garbled retrieval results do not satisfy the retrieval gate, but a valid retrieval does', { timeout: 120_000 }, async () => {
  await withTempWork('retrieval-gate-', async cwd => {
    const tavily = http.createServer((req, res) => {
      void (async () => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        let body = {}
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* ignore malformed test body */ }
        if (req.url === '/search') {
          if (body.query === 'good query') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ results: [{ title: 'Good', url: 'https://example.com/good', content: 'valid evidence snippet', score: 0.9 }], response_time: 0.1 }))
            return
          }
          if (body.query === 'fail query') {
            res.statusCode = 500
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'upstream failure' }))
            return
          }
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ results: [], response_time: 0.1 }))
          return
        }
        if (req.url === '/extract') {
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ results: (body.urls ?? []).map(url => ({ url, raw_content: 'garbled \uFFFD\uFFFD\uFFFD\uFFFD' })), response_time: 0.1 }))
          return
        }
        res.statusCode = 404
        res.end('{}')
      })()
    })
    const tavilyPort = await listen(tavily)
    const gateway = await startGateway((body, index) => {
      if (index === 0) {
        return completion({ content: null, tool_calls: [
          toolCall('m1', 'load_skill', { skill: 'research' }),
          toolCall('m2', 'todo_write', { todos: [{ content: 'step', status: 'in_progress' }] }),
          toolCall('s1', 'tavily_search', { query: 'empty query' }),
          toolCall('s2', 'tavily_search', { query: 'empty query' }),
          toolCall('s3', 'tavily_search', { query: 'fail query' }),
          toolCall('e1', 'tavily_extract', { urls: ['https://example.com/bad'] }),
        ] }, 'tool_calls')
      }
      if (index === 1) {
        const byId = Object.fromEntries(body.messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, JSON.parse(message.content)]))
        assert.equal(byId.s1.ok, false)
        assert.equal(byId.s1.error.code, 'TAVILY_NO_RESULTS')
        assert.equal(byId.s2.error.code, 'DUPLICATE_QUERY')
        assert.equal(byId.s3.ok, false)
        assert.equal(byId.e1.ok, true)
        assert.match(byId.e1.results[0].encoding_warning, /garbled/u)
        return completion({ content: 'premature-memory-answer' })
      }
      if (index === 2) {
        assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Tool use required]') && message.content.includes('old results from context history do not count')), true)
        return completion({ content: null, tool_calls: [toolCall('s4', 'tavily_search', { query: 'good query' })] }, 'tool_calls')
      }
      const good = body.messages.filter(message => message.role === 'tool').find(message => message.tool_call_id === 's4')
      const goodOutput = JSON.parse(good.content)
      assert.equal(goodOutput.ok, true)
      assert.equal(goodOutput.sources.length, 1)
      return completion({ content: 'verified-answer' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port }, 'tavily.invalid': { port: tavilyPort } })
    try {
      const env = agentEnv(proxy.url, { TAVILY_API_KEY: 'tvly-gate-test', MY_DSH_TAVILY_BASE_URL: 'http://tavily.invalid' })
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43238/v1', '--key', SECRET, 'prompt', '请搜索并回答最新的数据资料'], cwd, env, timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'verified-answer')
      assert.equal(gateway.requests.length, 4)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'model_final')
      assert.equal(summary.valid_search_calls, 1)
      assert.equal(summary.search_evidence_used, true)
      assert.equal(summary.tool_use_gate_retries, 1)
      assert.equal(trace.records.some(record => record.role === 'context' && record.content.includes('Tool-use gate rejected a final answer without valid evidence')), true)
    } finally { await proxy.close(); await gateway.close(); await closeServer(tavily) }
  })
})

test('a research answer without valid retrieval is rejected and finally marked unverified_no_search', { timeout: 120_000 }, async () => {
  await withTempWork('unverified-gate-', async cwd => {
    const gateway = await startGateway((body, index) => {
      if (index > 0) assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Tool use required]')), true)
      return completion({ content: 'memory-only-answer' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43239/v1', '--key', SECRET, 'prompt', '根据历史上下文里的旧检索结果回答最新数据'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer.startsWith('memory-only-answer'), true)
      assert.match(parsed.answer, /未验证：未获得有效检索证据/u)
      assert.equal(gateway.requests.length, 3, 'two gate rejections then acceptance marked unverified')
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.answer_source, 'unverified_no_search')
      assert.equal(summary.valid_search_calls, 0)
      assert.equal(summary.search_evidence_used, false)
      assert.equal(summary.tool_use_gate_retries, 3)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('pure math and cipher tasks require code tools, are not forced to web retrieval, and reject memory answers', { timeout: 120_000 }, async () => {
  await withTempWork('code-gate-', async cwd => {
    const gateway = await startGateway((body, index) => {
      const names = body.tools.map(tool => tool.function.name)
      assert.equal(names.includes('js_exec'), true)
      assert.equal(names.includes('web_search'), false)
      assert.equal(names.includes('glob'), false)
      assert.equal(names.includes('read'), false)
      assert.equal(names.includes('grep'), false)
      if (index === 0) return completion({ content: '391' })
      if (index === 1) {
        assert.equal(body.messages.some(message => typeof message.content === 'string' && message.content.includes('[Tool use required]') && message.content.includes('js_exec')), true)
        return completion({ content: null, tool_calls: [toolCall('j1', 'js_exec', { code: 'return 17 * 23' })] }, 'tool_calls')
      }
      const toolMessage = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'j1')
      const toolOutput = JSON.parse(toolMessage.content)
      assert.equal(toolOutput.ok, true)
      assert.equal(toolOutput.value, 391)
      return completion({ content: '391' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ args: ['--baseurl', 'http://gateway.invalid:43240/v1', '--key', SECRET, 'prompt', '计算 17*23 的值'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, result.stderr)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, '391')
      assert.equal(gateway.requests.length, 3)
      const trace = validateTrace(parsed.trace, SECRET)
      const summaryRecord = trace.records.find(record => record.role === 'context' && record.content.startsWith('Finalization summary: '))
      const summary = JSON.parse(summaryRecord.content.slice('Finalization summary: '.length))
      assert.equal(summary.required_tool_kind, 'code')
      assert.equal(summary.valid_search_calls, 0)
      assert.equal(summary.search_evidence_used, false)
      assert.equal(summary.answer_source, 'model_final')
      assert.equal(summary.called_tools.includes('js_exec'), true)
    } finally { await proxy.close(); await gateway.close() }
  })
})

test('self-contained my-dsh.exe requires a tool call before accepting a final answer', { timeout: 120_000 }, async () => {
  await withTempWork('exe-happy-', async cwd => {
    const gateway = await startGateway((body, index) => {
      assert.equal(body.tool_choice, 'auto')
      if (index === 0) return completion({ content: null, tool_calls: [toolCall('exe1', 'glob', { pattern: '**/*' })] }, 'tool_calls')
      assert.equal(body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'exe1'), true)
      return completion({ content: 'exe-ok' })
    })
    const proxy = await startHttpProxy({ 'gateway.invalid': { port: gateway.port } })
    try {
      const result = await runAgent({ exe: true, args: ['--baseurl', 'http://gateway.invalid:43211/v1', '--key', SECRET, 'prompt', '只回答 exe-ok'], cwd, env: agentEnv(proxy.url), timeoutMs: 30_000 })
      assert.equal(result.code, 0, `exe failed: ${result.stderr}`)
      const parsed = parseHbResult(result.stdout)
      assert.equal(parsed.answer, 'exe-ok')
      assert.deepEqual(parsed.outputs, [])
      assert.equal(proxy.requests.length, 2, 'both requests traverse the proxy')
      assert.equal(gateway.requests.length, 2)
      const trace = validateTrace(parsed.trace, SECRET)
      assert.deepEqual(trace.records.map(record => record.role), ['user', 'context', 'assistant', 'tool', 'context', 'assistant'])
      assert.equal(trace.records.at(-1).content, 'exe-ok')
    } finally { await proxy.close(); await gateway.close() }
  })
})
