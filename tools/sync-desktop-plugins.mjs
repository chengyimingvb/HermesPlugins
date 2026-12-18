#!/usr/bin/env node
/**
 * Sync each plugin from this repo into the app: its `desktop/` tree to the
 * standalone plugin root (`<HERMES_HOME>/desktop-plugins/<id>/`) and its Python
 * half to the installed package (`<HERMES_HOME>/plugins/<id>/`), so ONE command
 * makes a repo edit live — the app watches the desktop copy and re-runs
 * `register()` on save, no reload, no restart.
 *
 * A symlink cannot replace this: the loader reads `<root>/<id>/plugin.js` while
 * the repo keeps the file at `<id>/desktop/plugin.js`.
 *
 *   node tools/sync-desktop-plugins.mjs                # every INSTALLED plugin, once
 *   node tools/sync-desktop-plugins.mjs git-ops        # named plugins only
 *   node tools/sync-desktop-plugins.mjs --watch        # re-sync on save
 *   node tools/sync-desktop-plugins.mjs --home PATH    # non-default HERMES_HOME
 *
 * `--home` may also be a profile home (`<hermes root>/profiles/<p>`): the
 * desktop root stays the shared `<hermes root>/desktop-plugins` (the app never
 * reads `<profile>/desktop-plugins`), while `<home>/plugins/<id>` is that
 * profile's package folder.
 *
 * A folder the app installed (`hermes plugins install`) carries a
 * `.hermes-package.json` marker in `<desktop root>/<id>/`; its `source` is the
 * package's own `desktop/` directory (`<...>/plugins/<id>/desktop`), which is
 * what the app reconciles from. For such a plugin the desktop half is written
 * to that `source` (never straight into the app-managed desktop copy), and the
 * Python half is written to `dirname(source)` plus `<home>/plugins/<id>` when
 * both exist and differ. An unreadable or malformed marker is an error, never a
 * silent skip.
 *
 * Named plugins are copied in whether or not the app root already has them; the
 * no-name batch only refreshes plugins it finds there, so a stray run never
 * installs a plugin the user never asked for.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildVeneer, VENEER_DIR } from './veneer-bundle.mjs'

const MARKER = '.hermes-package.json'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEBOUNCE_MS = 120
/** Same name rules as the backend's `_valid_name`; mirrors Windows folder naming. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\..*)?$/i
/** Never deployed: test fixtures and byte-code caches are not part of a package. */
const PACKAGE_SKIP = new Set(['tests', '__pycache__', 'node_modules', '.git'])

function validPluginId(id) {
  return (
    typeof id === 'string' &&
    ID_RE.test(id) &&
    !/[. ]$/.test(id) &&
    !WINDOWS_DEVICE.test(id)
  )
}

function parseArgs(argv) {
  let home = null
  let watch = false
  const names = []

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]

    if (arg === '--watch') {
      watch = true
    } else if (arg === '--home') {
      home = argv[index + 1] ?? null
      index += 1

      if (!home) {
        throw new Error('--home needs a path')
      }
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`)
    } else {
      if (!validPluginId(arg)) {
        throw new Error(`invalid plugin id ${JSON.stringify(arg)}`)
      }

      names.push(arg)
    }
  }

  const resolved =
    home ??
    process.env.HERMES_HOME ??
    (process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
      : path.join(os.homedir(), '.hermes'))

  return { home: path.resolve(resolved), names, watch }
}

/** Plugin folder names this repo publishes: `<id>/desktop/plugin.js` present. */
function discover() {
  return fs
    .readdirSync(REPO, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isFile(path.join(REPO, entry.name, 'desktop', 'plugin.js')))
    .map(entry => entry.name)
    .sort()
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** Compare two path components with the platform's case rules. */
function sameName(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Every file under `dir`, as paths relative to it. */
function walk(dir, prefix = '') {
  const out = []

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name

    if (entry.isDirectory()) {
      out.push(...walk(path.join(dir, entry.name), relative))
    } else if (entry.isFile()) {
      out.push(relative)
    }
  }

  return out
}

/**
 * Read `<desktopRoot>/<id>/.hermes-package.json` and return the validated
 * package `desktop/` folder it points at, or null when the folder is not
 * app-managed. A missing/invalid/unreadable marker source throws: silently
 * skipping would leave the app serving the old half.
 */
function markerSource(desktopRoot, id) {
  const markerPath = path.join(desktopRoot, id, MARKER)

  if (!fs.existsSync(markerPath)) {
    return null
  }

  let info

  try {
    info = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
  } catch (error) {
    throw new Error(`unreadable ${MARKER}: ${error instanceof Error ? error.message : String(error)}`)
  }

  const source = info && typeof info === 'object' ? info.source : null

  if (typeof source !== 'string' || !source.trim() || !path.isAbsolute(source)) {
    throw new Error(`invalid ${MARKER}: source must be an absolute path`)
  }

  const resolved = path.resolve(source)
  const packageDir = path.dirname(resolved)

  if (
    !sameName(path.basename(resolved), 'desktop') ||
    !sameName(path.basename(packageDir), id) ||
    !sameName(path.basename(path.dirname(packageDir)), 'plugins')
  ) {
    throw new Error(`invalid ${MARKER}: source ${resolved} is not a .../plugins/${id}/desktop path`)
  }

  if (!isDir(resolved)) {
    throw new Error(`${MARKER}: source directory does not exist: ${resolved}`)
  }

  // The lexical path can still be a symlink or an NTFS junction pointing elsewhere.
  // Require the REAL path to stay at `<real package>/desktop`.
  let realResolved
  let realPackageDir

  try {
    realResolved = fs.realpathSync(resolved)
    realPackageDir = fs.realpathSync(packageDir)
  } catch (error) {
    throw new Error(
      `${MARKER}: cannot resolve source ${resolved}: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  if (
    !sameName(path.basename(realResolved), 'desktop') ||
    !sameName(path.basename(realPackageDir), id) ||
    !sameName(path.basename(path.dirname(realPackageDir)), 'plugins') ||
    dirKey(realResolved) !== dirKey(path.join(realPackageDir, 'desktop'))
  ) {
    throw new Error(`${MARKER}: source ${resolved} resolves outside .../plugins/${id}/desktop: ${realResolved}`)
  }

  return resolved
}

/** Copy `desktop/` over the app-owned target copy (the marker `source` for an
 *  app-managed plugin — never straight into `<desktop root>/<id>/`, which the
 *  app reconciles itself from `source`). Returns the files rewritten plus the
 *  target and marker source. */
function syncOne(desktopRoot, id) {
  const source = markerSource(desktopRoot, id)
  const from = path.join(REPO, id, 'desktop')
  const to = source ?? path.join(desktopRoot, id)
  const written = []

  for (const file of walk(from)) {
    const fileSource = path.join(from, file)
    const target = path.join(to, file)
    const bytes = fs.readFileSync(fileSource)

    if (isFile(target) && fs.readFileSync(target).equals(bytes)) {
      continue
    }

    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
    written.push(file)
  }

  return { written, target: to, source }
}

/** Normalised comparison key for a directory path (case-insensitive on Windows). */
function dirKey(dir) {
  const resolved = path.resolve(dir)

  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Installed package folders for the Python half. For an app-managed plugin the
 * marker's package (`dirname(source)`) is the real one; `<home>/plugins/<id>`
 * is added too when it exists and is a different folder (a default-root package
 * beside the profile one). Deduped, and an absent folder is never created.
 */
function packageTargets(id, source) {
  const targets = []
  const seen = new Set()

  const add = dir => {
    if (!isDir(dir)) {
      return
    }

    const key = dirKey(dir)

    if (seen.has(key)) {
      return
    }

    seen.add(key)
    targets.push(path.resolve(dir))
  }

  if (source) {
    add(path.dirname(source))
  }

  add(path.join(home, 'plugins', id))

  return targets
}

/**
 * Copy the plugin's Python half (`__init__.py`, `plugin.yaml`, `dashboard/`,
 * `desktop/`) over one installed package folder.
 *
 * The app re-copies `desktop/` out of the package folder named by `source` in
 * the app root's `.hermes-package.json`, so a backend or manifest edit that
 * never lands there is invisible to the running plugin. Returns the rewritten
 * files, or null when the folder does not exist (nothing to update without
 * inventing an install).
 */
function syncPackage(id, to) {
  if (!isDir(to)) {
    return null
  }

  const written = []

  for (const file of walk(path.join(REPO, id))) {
    if (file.split('/').some(part => PACKAGE_SKIP.has(part))) {
      continue
    }

    const bytes = fs.readFileSync(path.join(REPO, id, file))
    const target = path.join(to, file)

    if (isFile(target) && fs.readFileSync(target).equals(bytes)) {
      continue
    }

    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
    written.push(file)
  }

  return written
}

/** veneer is built from veneer/src: never sync a stale bundle. */
function rebuildVeneer() {
  try {
    const output = buildVeneer()
    const target = path.join(VENEER_DIR, 'desktop', 'plugin.js')

    if (!isFile(target) || fs.readFileSync(target, 'utf8') !== output) {
      fs.writeFileSync(target, output)
    }
  } catch (error) {
    console.error(`veneer rebuild failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

rebuildVeneer()

const { home, names, watch } = parseArgs(process.argv.slice(2))
/** `--home` may be a profile home (`<root>/profiles/<p>`): the app only reads the
 *  shared desktop-plugins root, never `<profile>/desktop-plugins`. */
function desktopRootFor(dir) {
  const parent = path.dirname(dir)
  return sameName(path.basename(parent), 'profiles') ? path.dirname(parent) : dir
}

const ROOT = path.join(desktopRootFor(home), 'desktop-plugins')
const install = names.length > 0
const stamp = () => new Date().toTimeString().slice(0, 8)
const ids = (install ? names : discover()).filter(id => {
  if (isFile(path.join(REPO, id, 'desktop', 'plugin.js'))) {
    return true
  }

  console.error(`${id}: no desktop/plugin.js in this repo`)
  process.exitCode = 1

  return false
})

if (ids.length === 0) {
  console.error('nothing to sync')
  process.exit(1)
}

console.log(`${stamp()} root=${ROOT}`)

function run(id, install) {
  if (!install && !fs.existsSync(path.join(ROOT, id))) {
    console.log(`${stamp()} ${id}: not installed — pass its name to copy it in`)

    return
  }

  try {
    const { written, target, source } = syncOne(ROOT, id)

    console.log(
      `${stamp()} ${id}: ${
        written.length > 0 ? `synced ${written.join(', ')}` : 'already current'
      }${source ? ` → ${target}` : ''}`
    )

    // The Python half: only where a package is installed, so a JS-only plugin says nothing.
    for (const packageDir of packageTargets(id, source)) {
      const packaged = syncPackage(id, packageDir)

      if (packaged) {
        console.log(
          `${stamp()} ${id}: ${
            packaged.length > 0 ? `package synced ${packaged.join(', ')}` : 'package already current'
          } → ${packageDir}`
        )
      }
    }
  } catch (error) {
    process.exitCode = 1
    console.error(`${stamp()} ${id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Watch `dir` recursively, falling back to per-file watches where the platform
 *  has no recursive watch (Linux), so a save anywhere in `desktop/` syncs. */
function watchDir(dir, onChange) {
  try {
    fs.watch(dir, { recursive: true }, onChange)

    return
  } catch {
    for (const file of walk(dir)) {
      fs.watch(path.join(dir, file), onChange)
    }
  }
}

for (const id of ids) {
  run(id, install)
}

if (!watch) {
  process.exit()
}

// One timer per plugin: a shared one would swallow the other plugin's pending
// sync when two folders change inside the same debounce window.
const watched = ids.filter(id => install || fs.existsSync(path.join(ROOT, id)))
const timers = new Map()

for (const id of watched) {
  const onChange = (event, file) => {
    clearTimeout(timers.get(id))
    timers.set(
      id,
      setTimeout(() => {
        console.log(`${stamp()} ${id}: ${event} ${file ?? ''}`)

        if (id === 'veneer') {
          rebuildVeneer()
        }

        run(id, install)
      }, DEBOUNCE_MS)
    )
  }

  watchDir(path.join(REPO, id, 'desktop'), onChange)

  // veneer's sources live one level up; a save there rebuilds the bundle first.
  if (id === 'veneer') {
    watchDir(path.join(VENEER_DIR, 'src'), onChange)
  }
}

console.log(`${stamp()} watching ${watched.length} plugin(s) — Ctrl-C to stop`)
