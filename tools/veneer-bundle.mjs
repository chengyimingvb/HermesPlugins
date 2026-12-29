/**
 * Build the single-file veneer desktop bundle from veneer/src/*.js.
 *
 * The loader evaluates a desktop plugin as ONE blob module and refuses
 * relative imports (only @hermes/plugin-sdk and react* resolve), so the seven
 * module sources are wrapped into factory functions here and concatenated with
 * the veneer shell. Each factory keeps its own lexical scope: names like ID,
 * STYLE_ID, MESSAGES and the pref helpers stay private to one module.
 *
 * Deterministic: the same sources always produce the same bytes (LF only).
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const VENEER_DIR = path.join(REPO, 'veneer')

/** Module source → factory function name. Order is the bundle order. */
export const MODULES = [
  ['bubble-layout.js', 'createBubbleLayoutModule'],
  ['bubble-process.js', 'createBubbleProcessModule'],
  ['sidebar-toolkit.js', 'createSidebarToolkitModule'],
  ['chat-switch-fade.js', 'createChatSwitchFadeModule'],
  ['newchat.js', 'createNewChatModule'],
  ['tabs.js', 'createTabsModule'],
  ['quick-commands.js', 'createQuickCommandsModule']
]

const IMPORT_RE = /^import\s+[\s\S]*?from\s+'[^']+'\r?\n/gm

/** Split a source file into its import statements and the rest. */
function splitImports(source) {
  const imports = []

  const body = source.replace(IMPORT_RE, statement => {
    imports.push(statement)
    return ''
  }).trimStart()

  return { imports, body }
}

/** Merge every file's named imports per package into one import block. */
function mergeImports(statements) {
  const byPackage = new Map()
  const order = []

  for (const statement of statements) {
    const match = /^import\s+\{([\s\S]*?)\}\s+from\s+'([^']+)'\s*\r?\n$/.exec(statement)

    if (!match) {
      throw new Error(`unsupported import statement in veneer source:\n${statement}`)
    }

    const pkg = match[2]

    if (!byPackage.has(pkg)) {
      byPackage.set(pkg, new Set())
      order.push(pkg)
    }

    for (const raw of match[1].split(',')) {
      const name = raw.trim()

      if (name) {
        byPackage.get(pkg).add(name)
      }
    }
  }

  return order
    .map(pkg => {
      const names = [...byPackage.get(pkg)]
      const line = `import { ${names.join(', ')} } from '${pkg}'`

      return line.length <= 100 ? `${line}\n` : `import {\n${names.map(n => `  ${n}`).join(',\n')}\n} from '${pkg}'\n`
    })
    .join('')
}

/** Wrap one module source in its factory. */
function wrapModule(file, factoryName) {
  const source = fs.readFileSync(path.join(VENEER_DIR, 'src', file), 'utf8').replace(/\r\n/g, '\n')
  const { imports, body } = splitImports(source)
  const marker = 'export default {'
  const at = body.indexOf(marker)

  if (at === -1) {
    throw new Error(`${file}: missing export default object`)
  }

  const wrapped = `${body.slice(0, at)}return {${body.slice(at + marker.length)}`

  return {
    imports,
    code: `// ── module: ${file.replace(/\.js$/, '')} (factory scope) ───────────────\nfunction ${factoryName}() {\n${wrapped.trimEnd()}\n}\n`
  }
}

/** Concatenation does not parse JS. Check the final ESM before writing either copy. */
export function checkVeneer(output) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: output, encoding: 'utf8', windowsHide: true
  })
  if (result.error || result.status !== 0) {
    throw result.error || new Error(`veneer syntax check failed: ${result.stderr}`)
  }
}

/** Build the full bundle text. */
export function buildVeneer() {
  const sideSource = fs.readFileSync(path.join(VENEER_DIR, 'src', 'veneer.js'), 'utf8').replace(/\r\n/g, '\n')
  const side = splitImports(sideSource)
  const factories = MODULES.map(([file, factoryName]) => wrapModule(file, factoryName))
  const imports = mergeImports([side.imports, ...factories.map(module => module.imports)].flat())

  return (
    '/**\n' +
    ' * GENERATED FILE — do not edit by hand.\n' +
    ' * Source: veneer/src/*.js. Rebuild: node tools/build-veneer.mjs\n' +
    ' */\n\n' +
    imports +
    '\n' +
    '// ── veneer shell ───────────────────────────────────────────────────────────\n' +
    side.body.trimEnd() +
    '\n\n' +
    factories.map(module => module.code).join('\n')
  )
}
