import { spawnSync } from 'node:child_process'

const allowed = new Set(['react', 'react/jsx-runtime', '@hermes/plugin-sdk'])

// Ask Node's ESM parser for the actual static dependencies, including side
// effect imports and re-exports. Never link or evaluate the plugin. Pass its
// bytes over stdin so the check covers the exact version about to be written.
const parse = `
  const source = require('node:fs').readFileSync(0, 'utf8')
  const mod = new (require('node:vm').SourceTextModule)(source)
  const imports = mod.moduleRequests?.map(request => request.specifier) ?? mod.dependencySpecifiers
  process.stdout.write(JSON.stringify(imports))
`

export function checkDesktop(id, source) {
  if (!source.toString().trim()) throw new Error(`${id}: empty desktop/plugin.js`)
  const result = spawnSync(process.execPath, [
    '--experimental-vm-modules', '--no-warnings', '--input-type=commonjs', '-e', parse
  ], { input: source, encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${id} syntax check failed: ${result.stderr.trim()}`)
  const bad = JSON.parse(result.stdout).filter(name => !allowed.has(name))
  if (bad.length) throw new Error(`${id}: unsupported desktop imports: ${bad.join(', ')}`)
}
