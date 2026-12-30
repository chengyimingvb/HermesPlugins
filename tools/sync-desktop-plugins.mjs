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
 * both exist and differ. Marker paths must stay inside this Hermes root.
 * Linked paths and invalid markers stop that plugin before any installed write.
 *
 * Named plugins are copied in whether or not the app root already has them; the
 * no-name batch only refreshes plugins it finds there, so a stray run never
 * installs a plugin the user never asked for.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { buildVeneer, MODULES, VENEER_DIR } from './veneer-bundle.mjs'
import { checkDesktop } from './check-desktop.mjs'

const MARKER = '.hermes-package.json'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEBOUNCE_MS = 120
/** Same name rules as the backend's `_valid_name`; mirrors Windows folder naming. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\..*)?$/i
/** Never deployed: test fixtures and byte-code caches are not part of a package. */
const PACKAGE_SKIP = new Set(['tests', '__pycache__', 'node_modules', '.git', '.venv', '.pytest_cache', '.mypy_cache'])
const TEMP_PREFIX = '.hermes-sync-'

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

      if (!home || home.startsWith('--')) {
        throw new Error('--home needs a path')
      }
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown flag ${arg}`)
    } else {
      if (!validPluginId(arg)) {
        throw new Error(`invalid plugin id ${JSON.stringify(arg)}`)
      }

      if (!names.some(name => sameName(name, arg))) {
        names.push(sameName(arg, 'veneer') ? 'veneer' : arg)
      }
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

/** Compare two path components with the platform's case rules. */
function sameName(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** The app only reads the shared desktop-plugins root, even for a profile home. */
function desktopRootFor(dir) {
  const parent = path.dirname(dir)
  return sameName(path.basename(parent), 'profiles') ? path.dirname(parent) : dir
}

const { home, names, watch } = parseArgs(process.argv.slice(2))
const hermesRoot = desktopRootFor(home)
const ROOT = path.join(hermesRoot, 'desktop-plugins')
const install = names.length > 0
const stamp = () => new Date().toTimeString().slice(0, 8)

/** Check every component before opening it. lstat catches dangling links and NTFS junctions. */
function inspect(base, target) {
  const relative = path.relative(base, target)
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error(`path outside ${base}: ${target}`)
  }

  let current = base
  let info
  for (const part of ['', ...relative.split(path.sep)]) {
    current = path.join(current, part)
    info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!info) {
      return undefined
    }
    if (info.isSymbolicLink()) {
      throw new Error(`refusing linked path: ${current}`)
    }
  }
  return info
}

function skipEntry(name) {
  const key = process.platform === 'win32' ? name.toLowerCase() : name
  return PACKAGE_SKIP.has(key) || key.startsWith(TEMP_PREFIX) || sameName(name, MARKER)
}

/** Prune junk folders before opening them. Ignore linked source entries. */
function* walk(dir, prefix = '', onDirectory) {
  onDirectory?.(dir)
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipEntry(entry.name) || entry.isSymbolicLink()) {
      continue
    }
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      yield* walk(path.join(dir, entry.name), relative, onDirectory)
    } else if (entry.isFile()) {
      yield relative
    }
  }
}

function discover() {
  return fs
    .readdirSync(REPO, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && validPluginId(entry.name))
    .map(entry => entry.name)
    .filter(id => {
      try {
        return id === 'veneer' || inspect(REPO, path.join(REPO, id, 'desktop', 'plugin.js'))?.isFile()
      } catch (error) {
        reportError(id, error)
        return false
      }
    })
    .sort()
}

/** An app-managed desktop copy is only refreshed via its installed package. */
function markerSource(id) {
  const marker = path.join(ROOT, id, MARKER)
  const stat = inspect(hermesRoot, marker)
  if (!stat) {
    return null
  }
  if (!stat.isFile()) {
    throw new Error(`invalid ${MARKER}: expected a regular file`)
  }

  let info
  try {
    info = JSON.parse(fs.readFileSync(marker, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`unreadable ${MARKER}: ${error.message}`)
  }

  const source = info?.source
  if (typeof source !== 'string' || !path.isAbsolute(source)) {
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
  if (!inspect(hermesRoot, resolved)?.isDirectory()) {
    throw new Error(`${MARKER}: source directory does not exist: ${resolved}`)
  }
  return resolved
}

/** Replace a complete file in one rename, leaving the previous file in place on failure. */
function replaceFile(target, bytes, previous) {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, TEMP_PREFIX + randomUUID())
  const fd = fs.openSync(temp, 'wx', previous?.mode)
  try {
    try {
      fs.writeFileSync(fd, bytes)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, target)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}

/** Build only when syncing veneer. A broken source must never publish an old bundle. */
let builtVeneer
function rebuildVeneer() {
  for (const file of ['veneer.js', ...MODULES.map(([name]) => name)]) {
    if (!inspect(REPO, path.join(VENEER_DIR, 'src', file))?.isFile()) {
      throw new Error(`missing veneer/src/${file}`)
    }
  }
  const output = buildVeneer()
  const target = path.join(VENEER_DIR, 'desktop', 'plugin.js')
  const previous = inspect(REPO, target)

  if (output !== builtVeneer) checkDesktop('veneer', output)
  if (!previous || fs.readFileSync(target, 'utf8') !== output) {
    replaceFile(target, output, previous)
  }
  builtVeneer = output
}

// In watch mode a backend-only edit need not start another parser process.
const checkedEntries = new Map()

/** Read each source once. Validate every target before replacing any installed file. */
function syncOne(id) {
  const source = markerSource(id)
  const desktop = { dir: source ?? path.join(ROOT, id), written: [] }
  const packages = []
  const addPackage = dir => {
    if (!packages.some(item => sameName(item.dir, dir)) && inspect(hermesRoot, dir)?.isDirectory()) {
      packages.push({ dir, written: [] })
    }
  }
  if (source) {
    addPackage(path.dirname(source))
  }
  addPackage(path.join(home, 'plugins', id))

  const from = path.join(REPO, id)
  if (id === 'veneer') {
    rebuildVeneer()
  }
  if (!inspect(REPO, path.join(from, 'desktop', 'plugin.js'))?.isFile()) {
    throw new Error('no desktop/plugin.js in this repo')
  }

  const changes = []
  const files = packages.length ? walk(from) : walk(path.join(from, 'desktop'), 'desktop')
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(from, file))
    if (file === 'desktop/plugin.js') {
      if (id === 'veneer') {
        if (!bytes.equals(Buffer.from(builtVeneer))) throw new Error('bundle changed during sync')
      } else if (!checkedEntries.get(id)?.equals(bytes)) {
        checkDesktop(id, bytes)
        if (watch) checkedEntries.set(id, bytes)
      }
    }
    const plan = (group, relative) => {
      const target = path.join(group.dir, relative)
      const previous = inspect(hermesRoot, target)
      if (previous) {
        if (!previous.isFile()) {
          throw new Error(`expected a regular file: ${target}`)
        }
        if (previous.size === bytes.length && fs.readFileSync(target).equals(bytes)) {
          return
        }
      }
      changes.push({ target, bytes, previous })
      group.written.push(relative)
    }
    const isDesktop = file.startsWith('desktop/')
    if (isDesktop) {
      plan(desktop, file.slice('desktop/'.length))
    }
    for (const pkg of packages) {
      if (!isDesktop || !sameName(path.join(pkg.dir, 'desktop'), desktop.dir)) {
        plan(pkg, file)
      }
    }
  }
  for (const { target, bytes, previous } of changes) {
    replaceFile(target, bytes, previous)
  }

  const status = group => group.written.length ? `synced ${group.written.join(', ')}` : 'already current'
  console.log(`${stamp()} ${id}: ${status(desktop)}${source ? ` → ${desktop.dir}` : ''}`)
  for (const pkg of packages) {
    console.log(`${stamp()} ${id}: package ${status(pkg)} → ${pkg.dir}`)
  }
}

function reportError(id, error) {
  process.exitCode = 1
  console.error(`${stamp()} ${id}: ${error instanceof Error ? error.message : String(error)}`)
}

function run(id) {
  try {
    if (!install && !inspect(hermesRoot, path.join(ROOT, id))) {
      console.log(`${stamp()} ${id}: not installed — pass its name to copy it in`)
      return false
    }
    syncOne(id)
  } catch (error) {
    reportError(id, error)
  }
  // Keep watching after a build failure so fixing the source can retry.
  return true
}

/** Watch directories instead of files so editor rename-on-save and new modules work
 *  on every platform. A rename also refreshes the watched directory set. */
function watchPlugin(id) {
  const dir = path.join(REPO, id)
  if (!inspect(REPO, dir)?.isDirectory()) {
    return false
  }
  const watchers = new Map()
  let timer
  let refresh = false

  const changed = (event, name) => {
    if (name && skipEntry(name)) {
      return
    }
    refresh ||= event === 'rename'
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        if (refresh) {
          refresh = false
          updateWatches()
        }
        console.log(`${stamp()} ${id}: ${event} ${name ?? ''}`)
        run(id)
      } catch (error) {
        reportError(id, error)
      }
    }, DEBOUNCE_MS)
  }

  function updateWatches() {
    const current = new Set()
    const add = subdir => {
      current.add(subdir)
      if (watchers.has(subdir)) {
        return
      }
      const watcher = fs.watch(subdir, (event, name) => {
        if (id === 'veneer' && name === 'plugin.js' && subdir === path.join(dir, 'desktop') && builtVeneer) {
          // Suppress our own write. A concurrent editor rename can leave this
          // path briefly missing; retry in the regular debounced sync below.
          const file = path.join(subdir, name)
          try {
            if (inspect(REPO, file)?.isFile() && fs.readFileSync(file, 'utf8') === builtVeneer) {
              return
            }
          } catch {
            // run() reports persistent errors without terminating the watcher.
          }
        }
        changed(event, name)
      })
      watcher.on('error', error => {
        watcher.close()
        watchers.delete(subdir)
        if (fs.existsSync(subdir)) {
          reportError(id, error)
        }
        changed('rename')
      })
      watchers.set(subdir, watcher)
    }
    for (const _file of walk(dir, '', add)) {
      // Directory callbacks install watches while traversing the tree.
    }
    for (const [subdir, watcher] of watchers) {
      if (!current.has(subdir)) {
        watcher.close()
        watchers.delete(subdir)
      }
    }
  }
  updateWatches()
  return true
}

const ids = install ? names : discover()
if (ids.length === 0) {
  console.error('nothing to sync')
  process.exitCode = 1
}

console.log(`${stamp()} root=${ROOT}`)
let watched = 0
for (const id of ids) {
  const active = run(id)
  if (watch && active) {
    try {
      if (watchPlugin(id)) {
        watched++
      }
    } catch (error) {
      reportError(id, error)
    }
  }
}
if (watch) {
  console.log(`${stamp()} watching ${watched} plugin(s) — Ctrl-C to stop`)
}
