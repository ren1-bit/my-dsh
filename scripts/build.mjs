/** Build my-dsh: one bundled ESM entry (runtime zero tsx) + one self-contained Windows exe. */
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const integrationDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(integrationDir, '..', '..')
const localNode = join(integrationDir, '.runtime', 'node.exe')
const nodeExecutable = process.env.MY_DSH_NODE ?? (existsSync(localNode) ? localNode : process.execPath)
const require = createRequire(import.meta.url)

function findPackage(prefix) {
  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
  const names = readdirSync(pnpmDir).filter(name => name.startsWith(prefix)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  for (const name of names) {
    const root = join(pnpmDir, name, 'node_modules')
    const packageDir = join(root, prefix.replace(/@[^@]+$/u, '').replace(/-/gu, '/'))
    if (prefix.startsWith('esbuild@') && existsSync(join(root, 'esbuild', 'lib', 'main.js'))) return join(root, 'esbuild')
    if (prefix.startsWith('undici@') && existsSync(join(root, 'undici', 'index.js'))) return join(root, 'undici')
    if (packageDir !== '' && existsSync(packageDir)) return packageDir
  }
  throw new Error(`Cannot find ${prefix} in ${pnpmDir}`)
}

const esbuild = require(findPackage('esbuild@'))
const undiciDir = findPackage('undici@')
const distDir = join(integrationDir, 'dist')
const buildDir = join(integrationDir, '.dist-build')
const exeDir = join(integrationDir, 'dist-exe')
const esmPath = join(distDir, 'my-dsh.mjs')
const cjsPath = join(buildDir, 'my-dsh.cjs')
const seaConfigPath = join(buildDir, 'sea-config.json')
const blobPath = join(buildDir, 'my-dsh-prep.blob')
const outputExe = join(exeDir, 'my-dsh.exe')
const entry = join(integrationDir, 'src', 'main.ts')
mkdirSync(distDir, { recursive: true })
rmSync(buildDir, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })
mkdirSync(exeDir, { recursive: true })

const common = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  sourcemap: false,
  legalComments: 'none',
  alias: { undici: undiciDir },
  logLevel: 'info',
}

await esbuild.build({
  ...common,
  entryPoints: [entry],
  outfile: esmPath,
  format: 'esm',
  banner: { js: "import { createRequire as __myDshCreateRequire } from 'node:module'; const require = __myDshCreateRequire(import.meta.url);" },
})
await esbuild.build({ ...common, entryPoints: [entry], outfile: cjsPath, format: 'cjs' })
await esbuild.build({ ...common, entryPoints: [join(integrationDir, 'src', 'lib.ts')], outfile: join(distDir, 'lib.mjs'), format: 'esm', banner: { js: "import { createRequire as __myDshCreateRequire } from 'node:module'; const require = __myDshCreateRequire(import.meta.url);" } })

const esmCheck = spawnSync(nodeExecutable, [esmPath, '--help'], { encoding: 'utf8', windowsHide: true })
if (esmCheck.status !== 0 || !(esmCheck.stdout ?? '').startsWith('usage: my-dsh ')) {
  throw new Error(`ESM entry failed smoke check: status=${String(esmCheck.status)} stdout=${JSON.stringify((esmCheck.stdout ?? '').slice(0, 300))} stderr=${JSON.stringify((esmCheck.stderr ?? '').slice(0, 1000))}`)
}

writeFileSync(seaConfigPath, JSON.stringify({ main: cjsPath, output: blobPath, disableExperimentalSEAWarning: true }, null, 2))
const blobResult = spawnSync(nodeExecutable, ['--experimental-sea-config', seaConfigPath], { cwd: buildDir, encoding: 'utf8', windowsHide: true })
if (blobResult.status !== 0) throw new Error(`SEA blob generation failed: ${blobResult.stderr ?? ''}`)

const staged = join(buildDir, `my-dsh-injected-${process.pid}-${Date.now()}.exe`)
copyFileSync(nodeExecutable, staged)
const python = process.env.MY_DSH_PYTHON ?? 'python'
let injected = false
for (let attempt = 1; attempt <= 6; attempt += 1) {
  const injection = spawnSync(python, [join(integrationDir, 'scripts', 'inject-sea.py'), staged, blobPath, 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { encoding: 'utf8', windowsHide: true })
  if (injection.stdout) process.stdout.write(injection.stdout)
  if (injection.status === 0) { injected = true; break }
  process.stderr.write(injection.stderr ?? '')
  if (attempt < 6) await new Promise(resolveDelay => setTimeout(resolveDelay, 1000))
}
if (!injected) throw new Error('Win32 SEA injection failed; existing public executable was left untouched')

const exeCheck = spawnSync(staged, ['--help'], { encoding: 'utf8', windowsHide: true })
if (exeCheck.status !== 0 || !(exeCheck.stdout ?? '').startsWith('usage: my-dsh ')) {
  throw new Error(`SEA exe failed smoke check: status=${String(exeCheck.status)} stdout=${JSON.stringify((exeCheck.stdout ?? '').slice(0, 300))} stderr=${JSON.stringify((exeCheck.stderr ?? '').slice(0, 1000))}`)
}
rmSync(outputExe, { force: true })
renameSync(staged, outputExe)
const rootExe = join(repoRoot, 'my-dsh.exe')
if (process.env.MY_DSH_NO_ROOT_COPY !== '1') {
  rmSync(rootExe, { force: true })
  copyFileSync(outputExe, rootExe)
}
writeFileSync(join(distDir, 'build-info.json'), JSON.stringify({ esm: esmPath, exe: outputExe, rootExe, node: nodeExecutable, builtAt: new Date().toISOString(), esmBytes: statSync(esmPath).size, exeBytes: statSync(outputExe).size }, null, 2))
process.stdout.write(esmCheck.stdout ?? '')
process.stdout.write(`Built ${esmPath} (${(statSync(esmPath).size / 1024).toFixed(1)} KiB)\nBuilt ${outputExe} (${(statSync(outputExe).size / 1024 / 1024).toFixed(1)} MiB)\n`)
if (existsSync(rootExe)) process.stdout.write(`Copied to ${rootExe}\n`)
