#!/usr/bin/env node
/**
 * Test gate for every plugin in this repo. No dependencies, no browser:
 *
 *  1. STATIC  — each `<id>/desktop/plugin.js` parses as an ES module, imports
 *     only what the plugin loader can resolve, is LF-only, and carries no
 *     leftover debug probe; `plugin.yaml` matches the folder name.
 *  2. LOGIC   — the SHIPPED source is extracted and driven directly (no mirror):
 *       * bubble-layout's injected CSS contract: portal-scoped, out of the HUD,
 *         more specific than core's unlayered rules, full-width bubble + left text,
 *         and the hover tail moved back inside the bubble.
 *
 *   node tools/test-plugins.mjs            # all plugins
 *   node tools/test-plugins.mjs bubble-layout  # one plugin
 *
 * The live-app half cannot run headless (a packaged build exposes no CDP): a
 * plugin writes `console.error('[<tag>] …')` from inside itself and you grep
 * `$HERMES_HOME/logs/desktop.log`. See the plugin READMEs for that recipe.
 */
import { execFileSync } from 'node:child_process'
import { buildVeneer } from './veneer-bundle.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Note on `new Function` below: every string it builds comes from THIS REPO's own
 * `desktop/plugin.js`, read from disk a line earlier — the plugin source IS the
 * subject of the test, and there is no network, argv or user input on the path
 * into these bodies. `new Function` is what lets the tests drive the shipped
 * source instead of a hand-copied mirror of it.
 */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_IMPORTS = new Set(['react', 'react/jsx-runtime', '@hermes/plugin-sdk'])

let failures = 0

const pass = message => console.log(`  PASS ${message}`)
const fail = message => {
  failures += 1
  console.log(`  FAIL ${message}`)
}
const check = (name, condition, detail = '') => (condition ? pass(name) : fail(`${name}${detail ? ` — ${detail}` : ''}`))

const plugins = fs
  .readdirSync(REPO, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && fs.existsSync(path.join(REPO, entry.name, 'desktop', 'plugin.js')))
  .map(entry => entry.name)
  .sort()

const only = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
const targets = only.length > 0 ? only : plugins

// ── 1. static ────────────────────────────────────────────────────────────────
function staticChecks(id) {
  const dir = path.join(REPO, id)
  const file = path.join(dir, 'desktop', 'plugin.js')
  const source = fs.readFileSync(file, 'utf8')

  console.log(`\n[static] ${id}`)

  // ESM parse, on a .mjs copy so `import` statements are legal to --check.
  const probe = path.join(os.tmpdir(), `${id}-parse-check.mjs`)
  fs.writeFileSync(probe, source)

  try {
    execFileSync(process.execPath, ['--check', probe], { stdio: 'pipe' })
    pass('parses as an ES module')
  } catch (error) {
    fail(`parse error — ${String(error.stderr || error).split('\n').slice(0, 3).join(' ')}`)
  } finally {
    fs.rmSync(probe, { force: true })
    fs.rmSync(path.join(path.dirname(file), `${id}-parse-check.mjs`), { force: true })
  }

  // The loader hands the module a bare specifier set; anything else fails at load.
  const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(match => match[1])
  const bad = imports.filter(specifier => !ALLOWED_IMPORTS.has(specifier))
  check('imports resolve in the plugin loader', bad.length === 0, bad.join(', '))

  // LF-only: patch tools have flipped this file to CRLF before, which rewrites it.
  check(
    'LF line endings',
    !source.includes('\r'),
    `${(source.match(/\r\n/g) || []).length} CRLF line(s)`
  )

  // A plugin only gets the utilities the app's Tailwind build already emitted, and core reveals
  // its own hover-only controls through NAMED groups (`group-hover/tab:…`). A bare `group-hover:`
  // utility on a plugin element is therefore a class that does not exist — it looks right in
  // source and the element never becomes clickable in the app (measured: git-ops' copy button).
  const groupHover = [...source.matchAll(/className: '[^']*group-hover:[^']*'/g)].map(match => match[0])
  check(
    'no className leans on an unemitted group-hover: utility',
    groupHover.length === 0,
    groupHover.join(' | ').slice(0, 160)
  )

  // A forgotten probe is a shipped log line in the user's desktop.log.
  const probeLine = source
    .split('\n')
    .findIndex(line => /TEMP (PROBE|TEST PROBE|SAMPLER)|\[[a-z-]+-(probe|sampler)\]/.test(line))
  check('no leftover debug probe', probeLine === -1, probeLine === -1 ? '' : `line ${probeLine + 1}`)

  const manifest = fs.readFileSync(path.join(dir, 'plugin.yaml'), 'utf8')
  const name = /^name:\s*(\S+)/m.exec(manifest)?.[1]
  check('plugin.yaml name matches the folder', name === id, `name=${name}`)

  for (const field of ['version', 'description']) {
    check(`plugin.yaml declares ${field}`, new RegExp(`^${field}:`, 'm').test(manifest))
  }

  // Capabilities ▸ Plugins draws the desktop half's inventory line from the
  // default export's `description` (HermesPlugin.description) — a standalone
  // desktop plugin has no agent package row to borrow the plugin.yaml text,
  // so without it its row shows nothing. Keep it one short line.
  const exported = /export default \{([\s\S]*)$/.exec(source)?.[1] ?? ''
  const exportDescription = /^\s*description:\s*'([^'\n]*)',?\s*$/m.exec(exported)?.[1] ?? ''
  check(
    'default export carries a one-line description',
    exportDescription.trim().length > 0 && exportDescription.length <= 200,
    exportDescription ? `${exportDescription.length} chars` : 'missing description'
  )

  // Recommended, not required: the loader never reads it, `hermes plugins
  // validate` never asks for it.
  if (!/^requires_hermes:/m.test(manifest)) {
    console.log('  WARN plugin.yaml declares no requires_hermes (recommended)')
  }
}

// ── shared source-slice helper ──────────────────────────────────────────────
function extract(source, anchors) {
  for (const anchor of anchors) {
    if (!source.includes(anchor)) {
      return null
    }
  }

  const start = source.indexOf(anchors[0])
  const endAnchor = anchors[1]
  const end = source.indexOf(endAnchor, start)

  return source.slice(start, end === -1 ? undefined : end)
}

// ── 2e. git-ops · the status-bar chip (shipped source) ───────────────────────
/**
 * The chip is the only door onto the pane besides its tab: it must ask for the
 * contribution-SCOPED pane id, and it must never quote a branch the pane is not showing.
 * Driven from the file itself — the module-level atoms are evaluated for real, only
 * `host`, the jsx factory and the hooks are stubs.
 */
function gitopsChipChecks() {
  console.log('\n[logic] git-ops · status-bar chip (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const clsAt = source.indexOf('const STATUSBAR_CHIP_CLASS')
  const cls = clsAt < 0 ? null : source.slice(clsAt, source.indexOf("disabled:opacity-45'", clsAt) + 22)
  const open = extract(source, ['function openGitPane() {', 'function GitStatusChip() {'])
  const chip = extract(source, ['function GitStatusChip() {', '\nfunction GitPane() {'])
  const idLine = line('GIT_PANE_ID')
  const visLine = line('PANE_VISIBLE')
  const statusLine = line('$paneStatus')

  if (!cls || !open || !chip || !idLine || !visLine || !statusLine) {
    fail('could not extract GIT_PANE_ID / PANE_VISIBLE / $paneStatus / STATUSBAR_CHIP_CLASS / openGitPane / GitStatusChip')

    return
  }

  const build = ({ hasReveal = true, hasVisibility = true } = {}) => {
    const state = { visible: false, status: null, revealed: [], notified: [], asked: [] }
    const host = { notify: message => state.notified.push(message) }

    if (hasVisibility) {
      host.paneVisibility = id => {
        state.asked.push(id)

        return { get: () => state.visible }
      }
    }

    if (hasReveal) {
      host.revealPane = id => state.revealed.push(id)
    }

    const api = new Function(
      'ID',
      'host',
      'atom',
      'useValue',
      'usePluginI18n',
      'jsx',
      'jsxs',
      'Codicon',
      'console',
      `${[idLine, visLine, statusLine, cls, open, chip].join('\n')}
return { GIT_PANE_ID, GitStatusChip }`
    )(
      'git-ops',
      host,
      // $paneStatus is the one null-initialised atom sliced in; the probe drives it via `state`.
      value => ({ get: () => (value === null ? state.status : value) }),
      atom => atom.get(),
      () => key => ({ 'chip.label': 'Git', 'chip.open': 'open', 'chip.offscreen': 'offscreen' })[key] ?? key,
      (type, props, key) => ({ type, props, key }),
      (type, props, key) => ({ type, props, key }),
      'Codicon',
      { warn() {} }
    )

    return { ...api, state }
  }

  const labelOf = node => node.props.children[1].props.children

  {
    const { GIT_PANE_ID, GitStatusChip, state } = build()
    state.visible = false
    state.status = { branch: 'main', dirty: 3 }
    const node = GitStatusChip()

    check('the chip asks for the scoped pane id', GIT_PANE_ID === 'git-ops:pane' && state.asked.includes('git-ops:pane'), GIT_PANE_ID)
    check('a hidden pane leaves the bare label', labelOf(node) === 'Git', labelOf(node))
    check('a hidden pane has no active tint', !node.props.className.includes('bg-(--ui-bg-tertiary)'))
    node.props.onClick()
    check('the click reveals the pane', state.revealed.join() === 'git-ops:pane', state.revealed.join())
    check('a working click shows no toast', state.notified.length === 0)
  }

  {
    const { GitStatusChip, state } = build()
    state.visible = true
    state.status = { branch: 'main', dirty: 3 }
    const node = GitStatusChip()

    check('an on-screen pane shows branch + dirty', labelOf(node) === 'main *3', labelOf(node))
    check('an on-screen pane is tinted', node.props.className.includes('bg-(--ui-bg-tertiary)'))
    check('the tint keeps the core chip chrome', node.props.className.includes('text-[0.6875rem]'))
  }

  {
    const { GitStatusChip, state } = build()
    state.visible = true
    check('no status yet invents no branch', labelOf(GitStatusChip()) === 'Git')
  }

  {
    const { GitStatusChip, state } = build({ hasReveal: false })
    const node = GitStatusChip()
    node.props.onClick()
    check('an older desktop gets a toast, not a dead click', state.notified.length === 1)
    check('an older desktop never calls a missing door', state.revealed.length === 0)
  }

  {
    const { GitStatusChip, state } = build({ hasVisibility: false })
    const node = GitStatusChip()
    node.props.onClick()
    check('no paneVisibility: still renders', labelOf(node) === 'Git')
    check('no paneVisibility: still reveals', state.revealed.join() === 'git-ops:pane')
  }
}

// ── 2e-2. git-ops · the branch switcher inside the pane (shipped source) ──
/**
 * The switcher lives in the pane, under the repo list: it quotes the branch the pane drew,
 * loads the local-branch list only when its menu OPENS (one GET, never a timer), refuses to
 * open without a repo or while a mutation owns the repo, marks the branch already out, and
 * posts exactly one `git switch` for a pick — then reports it through `onSwitched`.
 */
async function gitopsBranchMenuChecks() {
  console.log('\n[logic] git-ops · branch switcher in the pane (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const menu = extract(source, ['function BranchMenu(', '\nfunction GitPane() {'])
  const stroke = line('STROKE')
  const muted = line('MUTED')
  const encLine = line('enc')

  if (!menu || !stroke || !muted || !encLine) {
    fail('could not extract BranchMenu / STROKE / MUTED / enc')

    return
  }

  const build = ({ repo = '/w/repo', branch = 'main', disabled = false, onFetch = null } = {}) => {
    const state = { notified: [], calls: [], switched: [], cleanups: [] }
    const host = { notify: message => state.notified.push(message) }
    const hooks = []
    let at = 0

    const api = async (route, body) => {
      state.calls.push({ route, body })
      if (onFetch) return onFetch(route, body)

      return { path: repo, current: 'main', detached: false, branches: [] }
    }
    const useState = initial => {
      const i = at++
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial

      return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next }]
    }
    const useRef = initial => {
      const i = at++
      if (!(i in hooks)) hooks[i] = { current: initial }

      return hooks[i]
    }
    const useCallback = fn => {
      at++

      return fn
    }
    // The effect stub keeps the cleanup: one case runs them to model an unmount, so a late
    // answer can be shown not to notify from a dead component.
    const useEffect = fn => {
      at++
      const cleanup = fn()

      if (typeof cleanup === 'function') state.cleanups.push(cleanup)
    }
    const part = name => (props, key) => ({ type: name, props, key })
    const MenuItem = part('DropdownMenuItem')
    const t = (key, ...args) => {
      const value = ({ 'branch.menu': 'menu', 'branch.none': 'none', 'branch.loading': 'loading',
        'branch.empty': 'empty', 'branch.detached': 'detached', 'branch.gone': 'gone',
        'branch.failed': 'failed', 'branch.switched': name => `switched:${name}`,
        'branch.switchFailed': why => `failed:${why}`, 'chip.label': 'Git' })[key] ?? key

      return typeof value === 'function' ? value(...args) : value
    }

    const rendered = new Function(
      'ID', 'host', 'usePluginI18n', 'jsx', 'jsxs', 'Codicon', 'console', 'api',
      'useState', 'useRef', 'useCallback', 'useEffect',
      'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
      `${[stroke, muted, encLine, menu].join('\n')}
return { BranchMenu }`
    )(
      'git-ops',
      host,
      () => t,
      (type, props, key) => ({ type, props, key }),
      (type, props, key) => ({ type, props, key }),
      'Codicon',
      { warn() {} },
      api,
      useState,
      useRef,
      useCallback,
      useEffect,
      part('DropdownMenu'),
      part('DropdownMenuTrigger'),
      part('DropdownMenuContent'),
      MenuItem
    )

    let tree = null
    // Mutable props: `disabled` has to be able to flip WHILE the menu is open, which is the
    // transition the pane's busy flag goes through when a mutation starts.
    const props = { repo, cwd: repo, branch, disabled }
    const render = () => {
      at = 0

      return (tree = rendered.BranchMenu({ ...props,
        onSwitched: data => state.switched.push(data) }))
    }
    const trigger = () => tree.props.children[0].props.children
    const content = () => tree.props.children[1]
    const flatten = node => !node || typeof node !== 'object'
      ? []
      : [node, ...(Array.isArray(node.props?.children)
        ? node.props.children.flatMap(flatten)
        : node.props?.children ? flatten(node.props.children) : [])]
    const rows = () => flatten(content()).filter(child => child.type === MenuItem)
    const labelOf = () => trigger().props.children[1].props.children

    return { state, props, render, trigger, content, rows, labelOf }
  }
  const tick = () => new Promise(done => setTimeout(done, 0))
  const listing = { path: '/w/repo', current: 'main', detached: false,
    branches: [{ name: 'main', upstream: 'origin/main', ahead: 1, behind: 0, gone: false, current: true },
      { name: 'feature/x', upstream: '', ahead: null, behind: null, gone: false },
      { name: 'old', upstream: 'origin/old', ahead: null, behind: 2, gone: true }] }

  {
    const ctx = build()
    ctx.render()
    check('the switcher quotes the branch the pane drew', ctx.labelOf() === 'main', ctx.labelOf())
  }

  {
    const ctx = build({ repo: '', branch: '' })
    ctx.render()
    ctx.trigger().props.onClick?.()
    check('no repo: the switcher says so instead of a blank name', ctx.labelOf() === 'none', ctx.labelOf())
    check('no repo: the trigger is disabled', ctx.trigger().props.disabled === true)
  }

  {
    const ctx = build({ onFetch: route => (route.startsWith('/branches')
      ? listing
      : { path: '/w/repo', branch: 'feature/x', previous: 'main', head: 'abcdef1', dirty: 0 }) })
    const tree = ctx.render()
    check('a closed menu costs no git call', ctx.state.calls.length === 0)
    tree.props.onOpenChange(true)
    await tick()
    ctx.render()

    check('opening asks /branches for THIS repo',
      ctx.state.calls.length === 1 && ctx.state.calls[0].route === '/branches?repo=%2Fw%2Frepo&cwd=%2Fw%2Frepo',
      JSON.stringify(ctx.state.calls))
    check('every local branch is a row', ctx.rows().length === 3, `${ctx.rows().length} rows`)
    check('the branch already out is marked, not clickable',
      ctx.rows()[0].props.disabled === true && ctx.rows()[0].props.children[0].props.name === 'check')
    check('drift rides the row', ctx.rows()[0].props.children[2].props.children === '↑1')
    check('a gone upstream is named', ctx.rows()[2].props.children[2].props.children === 'gone')

    ctx.rows()[1].props.onSelect()
    await tick()
    const post = ctx.state.calls.find(call => call.route === '/branch')
    check('a pick posts one git switch for that branch',
      Boolean(post) && post.body.repo === '/w/repo' && post.body.branch === 'feature/x',
      JSON.stringify(ctx.state.calls))
    check('a pick reports through onSwitched', ctx.state.switched.length === 1, JSON.stringify(ctx.state.switched))
    check('a pick toasts the new branch', ctx.state.notified[0]?.message === 'switched:feature/x',
      JSON.stringify(ctx.state.notified))
  }

  {
    // A mutation owns the repo before the click: the menu must not open, so no probe can race it.
    const ctx = build({ onFetch: () => listing })
    ctx.render()
    ctx.props.disabled = true
    ctx.render()
    check('a busy repo leaves the menu closed', ctx.trigger().props.disabled === true)
    ctx.render().props.onOpenChange(true)
    await tick()
    check('a busy repo opens no menu', ctx.state.calls.length === 0, JSON.stringify(ctx.state.calls))
  }

  {
    // A mutation starts WHILE the menu is open: the rows must go dead with the trigger.
    const ctx = build({ onFetch: () => listing })
    ctx.render().props.onOpenChange(true)
    await tick()
    ctx.render()
    check('the menu lists rows while the repo is free', ctx.rows().length === 3, `${ctx.rows().length} rows`)
    ctx.props.disabled = true
    ctx.render()
    check('a mutation starting mid-menu disables every actionable row',
      ctx.rows()[1].props.disabled === true && ctx.rows()[2].props.disabled === true)
    ctx.rows()[1].props.onSelect()
    await tick()
    check('a row clicked after the repo went busy posts nothing',
      !ctx.state.calls.some(call => call.route === '/branch'), JSON.stringify(ctx.state.calls))
  }

  {
    // A finished switch closes the menu itself instead of trusting Radix's close-on-select.
    const ctx = build({
      onFetch: route => (route.startsWith('/branches')
        ? listing
        : { path: '/w/repo', branch: 'feature/x', previous: 'main', head: 'abcdef1', dirty: 0 })
    })
    ctx.render().props.onOpenChange(true)
    await tick()
    ctx.render()
    ctx.rows()[1].props.onSelect()
    await tick()
    check('a finished switch closes the menu', ctx.render().props.open === false,
      String(ctx.render().props.open))
  }

  {
    // Unmounted mid-request: the answer must not notify or call back from a dead component.
    let release = null
    const ctx = build({
      onFetch: route => (route.startsWith('/branches')
        ? listing
        : new Promise(done => {
            release = () => done({ path: '/w/repo', branch: 'feature/x', previous: 'main',
              head: 'abcdef1', dirty: 0 })
          }))
    })
    ctx.render().props.onOpenChange(true)
    await tick()
    ctx.render()
    ctx.rows()[1].props.onSelect()
    await tick()
    ctx.render()
    check('the unmount cleanup is registered', ctx.state.cleanups.length > 0,
      String(ctx.state.cleanups.length))
    for (const cleanup of ctx.state.cleanups) cleanup()
    release()
    await tick()
    check('an answer landing after unmount notifies nobody', ctx.state.notified.length === 0,
      JSON.stringify(ctx.state.notified))
    check('an answer landing after unmount calls no onSwitched', ctx.state.switched.length === 0,
      JSON.stringify(ctx.state.switched))
  }

  {
    // Two picks in one window: the switch in flight owns the trigger and swallows the second.
    let release = null
    const ctx = build({
      onFetch: route => (route.startsWith('/branches')
        ? listing
        : new Promise(done => {
            release = () => done({ path: '/w/repo', branch: 'feature/x', previous: 'main',
              head: 'abcdef1', dirty: 0 })
          }))
    })
    ctx.render().props.onOpenChange(true)
    await tick()
    ctx.render()
    ctx.rows()[1].props.onSelect()
    await tick()
    ctx.render()
    check('a switch in flight disables the trigger', ctx.trigger().props.disabled === true)
    check('a switch in flight disables the other rows', ctx.rows()[2].props.disabled === true)
    ctx.rows()[2].props.onSelect()
    await tick()
    check('a second pick while switching posts nothing',
      ctx.state.calls.filter(call => call.route === '/branch').length === 1,
      JSON.stringify(ctx.state.calls))
    release()
    await tick()
    ctx.render()
    check('a finished switch re-enables the trigger', ctx.trigger().props.disabled === false)
  }
}

// ── 2e-3. git-ops · the REMOTE-branch switcher inside the pane (shipped source) ──
/**
 * The second row under the local switcher: it quotes the current branch's upstream (or says
 * there is none), loads the remote-branch list only when its menu OPENS, marks the remote ref
 * that is the current upstream, tags a row whose local twin exists, carries the local twin's
 * drift, and posts exactly one /remote-branch for a pick — toasting "created" vs "switched"
 * from the reply's `created` flag.
 */
async function gitopsRemoteBranchMenuChecks() {
  console.log('\n[logic] git-ops · remote branch switcher in the pane (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const menu = extract(source, ['function RemoteBranchMenu(', '\nfunction GitPane() {'])
  const stroke = line('STROKE')
  const muted = line('MUTED')
  const encLine = line('enc')

  if (!menu || !stroke || !muted || !encLine) {
    fail('could not extract RemoteBranchMenu / STROKE / MUTED / enc')

    return
  }

  const build = ({ repo = '/w/repo', upstream = 'origin/main', disabled = false, onFetch = null } = {}) => {
    const state = { notified: [], calls: [], switched: [] }
    const host = { notify: message => state.notified.push(message) }
    const hooks = []
    let at = 0

    const api = async (route, body) => {
      state.calls.push({ route, body })
      if (onFetch) return onFetch(route, body)

      return { path: repo, current: 'origin/main', branches: [] }
    }
    const useState = initial => {
      const i = at++
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial

      return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next }]
    }
    const useRef = initial => {
      const i = at++
      if (!(i in hooks)) hooks[i] = { current: initial }

      return hooks[i]
    }
    const useCallback = fn => {
      at++

      return fn
    }
    const useEffect = fn => {
      at++
      fn()
    }
    const part = name => (props, key) => ({ type: name, props, key })
    const MenuItem = part('DropdownMenuItem')
    const t = (key, ...args) => {
      const value = ({
        'branch.remote.menu': 'remote-menu', 'branch.remote.none': 'no-upstream',
        'branch.remote.loading': 'remote-loading', 'branch.remote.empty': 'remote-empty',
        'branch.remote.local': 'local-exists',
        'branch.remote.created': (name, remote) => `created:${name}:${remote}`,
        'branch.remote.switched': name => `switched:${name}`,
        'branch.remote.switchFailed': why => `failed:${why}`,
        'branch.failed': 'failed', 'chip.label': 'Git'
      })[key] ?? key

      return typeof value === 'function' ? value(...args) : value
    }

    const rendered = new Function(
      'ID', 'host', 'usePluginI18n', 'jsx', 'jsxs', 'Codicon', 'console', 'api',
      'useState', 'useRef', 'useCallback', 'useEffect',
      'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
      `${[stroke, muted, encLine, menu].join('\n')}\nreturn { RemoteBranchMenu }`
    )(
      'git-ops', host, () => t,
      (type, props, key) => ({ type, props, key }),
      (type, props, key) => ({ type, props, key }),
      'Codicon', { warn() {} }, api,
      useState, useRef, useCallback, useEffect,
      part('DropdownMenu'), part('DropdownMenuTrigger'), part('DropdownMenuContent'),
      MenuItem
    )

    let tree = null
    const props = { repo, cwd: repo, upstream, disabled }
    const render = () => {
      at = 0

      return (tree = rendered.RemoteBranchMenu({ ...props,
        onSwitched: data => state.switched.push(data) }))
    }
    const trigger = () => tree.props.children[0].props.children
    const content = () => tree.props.children[1]
    const flatten = node => !node || typeof node !== 'object'
      ? []
      : [node, ...(Array.isArray(node.props?.children)
        ? node.props.children.flatMap(flatten)
        : node.props?.children ? flatten(node.props.children) : [])]
    const rows = () => flatten(content()).filter(child => child.type === MenuItem)
    const labelOf = () => trigger().props.children[1].props.children

    return { state, props, render, trigger, content, rows, labelOf }
  }
  const tick = () => new Promise(done => setTimeout(done, 0))
  const listing = { path: '/w/repo', current: 'origin/main',
    branches: [
      { name: 'origin/main', remote: 'origin', branch: 'main', local: true, current: true,
        ahead: 1, behind: 0 },
      { name: 'origin/feature/x', remote: 'origin', branch: 'feature/x', local: false,
        current: false, ahead: 1, behind: 0 },
      { name: 'origin/old', remote: 'origin', branch: 'old', local: true, current: false,
        ahead: null, behind: 2 }] }

  {
    const ctx = build()
    ctx.render()
    check('the remote row quotes the current upstream', ctx.labelOf() === 'origin/main', ctx.labelOf())
    check('the remote row never opens a list before a click', ctx.state.calls.length === 0)
  }

  {
    const ctx = build({ upstream: '' })
    ctx.render()
    check('no upstream shows the "no upstream" label', ctx.labelOf() === 'no-upstream', ctx.labelOf())
  }

  {
    const ctx = build()
    ctx.render()
    ctx.props.disabled = true
    ctx.render()
    ctx.render().props.onOpenChange(true)
    await tick()
    check('a busy repo opens no remote menu', ctx.state.calls.length === 0,
      JSON.stringify(ctx.state.calls))
  }

  {
    const ctx = build({
      onFetch: route => route.startsWith('/remote-branches')
        ? listing
        : { path: '/w/repo', branch: 'feature/x', previous: 'main', remote: 'origin/feature/x',
          created: true, head: 'abcdef1', dirty: 0 }
    })
    const tree = ctx.render()
    tree.props.onOpenChange(true)
    await tick()
    ctx.render()
    check('opening asks /remote-branches for THIS repo',
      ctx.state.calls.length === 1
        && ctx.state.calls[0].route === '/remote-branches?repo=%2Fw%2Frepo&cwd=%2Fw%2Frepo',
      JSON.stringify(ctx.state.calls))
    check('every remote branch is a row', ctx.rows().length === 3, `${ctx.rows().length} rows`)
    check('the current upstream is marked, not clickable',
      ctx.rows()[0].props.disabled === true && ctx.rows()[0].props.children[0].props.name === 'check')
    check('a row with a local twin is tagged', ctx.rows()[0].props.children[2].props.children === 'local-exists')
    check('drift rides the row', ctx.rows()[2].props.children[3].props.children === '↓2')
    check('a remote without a local twin carries no invented tag or drift badge',
      ctx.rows()[1].props.children[2] === null && ctx.rows()[1].props.children[3] === null)

    ctx.rows()[1].props.onSelect()
    await tick()
    const post = ctx.state.calls.find(call => call.route === '/remote-branch')
    check('a pick posts one /remote-branch for that remote ref',
      Boolean(post) && post.body.repo === '/w/repo'
        && post.body.remote_branch === 'origin/feature/x', JSON.stringify(ctx.state.calls))
    check('a pick that created a local branch reports the creation',
      ctx.state.notified[0]?.message === 'created:feature/x:origin/feature/x',
      JSON.stringify(ctx.state.notified))
    check('a pick reports through onSwitched', ctx.state.switched.length === 1,
      JSON.stringify(ctx.state.switched))
  }

  {
    const ctx = build({
      onFetch: route => route.startsWith('/remote-branches')
        ? listing
        : { path: '/w/repo', branch: 'old', previous: 'main', remote: 'origin/old',
          created: false, head: 'abcdef1', dirty: 0 }
    })
    ctx.render().props.onOpenChange(true)
    await tick()
    ctx.render()
    ctx.rows()[2].props.onSelect()
    await tick()
    check('a pick that reused the local twin toasts a plain switch',
      ctx.state.notified[0]?.message === 'switched:old', JSON.stringify(ctx.state.notified))
  }

  // Wiring on the source itself: the second row sits in the pane and quotes status.upstream.
  check('the pane mounts RemoteBranchMenu', source.includes('jsx(RemoteBranchMenu, {'))
  check('the pane feeds it the checked-out branch upstream',
    source.includes("upstream: status ? status.upstream : ''"))
}

// ── 2f. git-ops · the browser door for page files (shipped source) ───────────
/**
 * Four rules decide whether a click lands in the browser or the editor, and each fails SILENTLY:
 * the suffix test must not catch a lookalike (`page.html.bak`), the list must be the SAVED one,
 * a deleted row must never reach the OS (porcelain v2 reports an XY pair, so the deletion is
 * ".D"/"D.", not "D"), and the string handed to `ctx.os.openExternal` must be a bare absolute
 * path INSIDE the work tree (a `file:` URL is routed to reveal-in-file-manager by the app).
 *
 * Two rules for the assertions themselves, both learned from a review that broke the gate:
 *   · every wiring assertion runs on COMMENT-STRIPPED source — a `// was: …` trailing comment
 *     otherwise satisfies a raw substring check while the code is broken;
 *   · the `ctxRef`/`store` globals the slices need are supplied AND the shipped wiring that arms
 *     them (`ctxRef = ctx` in register) is asserted, because a slice with an injected global
 *     passes whether or not the real plugin ever sets it.
 *
 * The `new Function` bodies are built from THIS repo's own `desktop/plugin.js`, read above: the
 * plugin source is the subject of the test and no network, argv or user input reaches them — the
 * same shape as every other slice in this file.
 */
function stripJsComments(text) {
  // Quote- and escape-aware, so a `//` inside a string literal is not a comment. Only used to
  // remove dead text from the subject before a substring assertion; nothing here is executed.
  // Regex literals are NOT recognised: a `/` standing in for a quote can make the stripper skip
  // the rest of that line. Harmless for the code lines these assertions target, but do not reuse
  // this to sanitise anything that matters.
  let out = ''
  let i = 0
  let quote = null
  let block = false

  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]

    if (block) {
      if (c === '*' && n === '/') {
        block = false
        i += 2
      } else {
        i += 1
      }
    } else if (quote) {
      out += c

      if (c === '\\') {
        out += n || ''
        i += 2

        continue
      }

      if (c === quote) quote = null
      i += 1
    } else if (c === '/' && n === '*') {
      block = true
      i += 2
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
    } else {
      if (c === "'" || c === '"' || c === '`') quote = c
      out += c
      i += 1
    }
  }

  return out
}

async function gitopsBrowserChecks() {
  console.log('\n[logic] git-ops · browser door for page files (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const code = stripJsComments(source)
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const prefLine = line('PREF_DEFAULTS')
  const prefsSrc = extract(source, ['const PREF_KEY', "/** '.meta, *.asset'"])
  const parse = extract(source, ['function parseSuffixes(text) {', '\n// ── files a browser should show'])
  const predicate = extract(source, ['function isBrowserFile(path, suffixes', '\n// porcelain v2 reports'])
  const deleted = extract(source, ['const isDeletedCode = (code) =>', '/** Open one repo-relative path'])
  const open = extract(source, ['async function openInBrowser(repo, path) {', '\n// ── scoped timers'])

  if (!prefLine || !prefsSrc || !parse || !predicate || !deleted || !open) {
    fail('could not extract PREF_DEFAULTS / prefs / parseSuffixes / isBrowserFile / isDeletedCode / openInBrowser')

    return
  }

  // Every build is wrapped: a slice that stopped compiling must FAIL this section, not abort the
  // whole gate with a stack trace that skips every later plugin.
  const build = (label, body, params = {}) => {
    try {
      return new Function(...Object.keys(params), body)(...Object.values(params))
    } catch (error) {
      fail(`${label} — the sliced source did not evaluate: ${error.message}`)

      return null
    }
  }

  const predicates = build(
    'isBrowserFile / isDeletedCode',
    [
      prefLine,
      parse,
      predicate,
      deleted,
      'return { isBrowserFile, isDeletedCode, parseSuffixes, PREF_DEFAULTS }'
    ].join('\n')
  )

  if (predicates) {
    const { isBrowserFile, isDeletedCode, parseSuffixes, PREF_DEFAULTS } = predicates
    const saved = parseSuffixes(PREF_DEFAULTS.browserSuffixes)

    check('the default list covers .html and .htm', saved.includes('.html') && saved.includes('.htm'), saved.join())
    check('a .html path is a browser file', isBrowserFile('src/index.html', saved) === true)
    check('a .htm path is a browser file', isBrowserFile('a/page.htm', saved) === true)
    check('the suffix test ignores case', isBrowserFile('SRC/Page.HTML', saved) === true)
    check('a lookalike suffix is NOT a page', isBrowserFile('page.html.bak', saved) === false, 'page.html.bak')
    check('a non-page file is untouched', isBrowserFile('a/main.ts', saved) === false)
    check('a missing path is not a page', isBrowserFile(null, saved) === false && isBrowserFile('', saved) === false)
    check('an omitted list fails CLOSED', isBrowserFile('a/x.html') === false, 'no default argument allowed')

    // The saved list is what runs, so a custom suffix takes effect and dropping .html must send
    // pages back to the editor.
    check('a custom suffix from the setting is honoured', isBrowserFile('a/readme.md', ['.md']) === true)
    check('dropping .html from the setting takes effect', isBrowserFile('a/x.html', ['.md']) === false)
    check('an empty setting sends every row to the editor', isBrowserFile('a/x.html', []) === false)

    // porcelain v2 hands the pane an XY pair; comparing against a bare "D" is dead code.
    check('a work-tree deletion is recognised', isDeletedCode('.D') === true)
    check('a staged deletion is recognised', isDeletedCode('D.') === true)
    // A bare D is not a shape this backend emits; it is covered so a future producer cannot make
    // the guard silently redundant.
    check('a bare D from another producer reads as a deletion', isDeletedCode('D') === true)
    check('a modified file is not a deletion', isDeletedCode('.M') === false, String(isDeletedCode('.M')))
    check('a rename is not a deletion', isDeletedCode('R.') === false, String(isDeletedCode('R.')))
    // Conflicts: "ours deleted" reads as a deletion row (its diff is the answer), a plain
    // both-modified conflict does not. Pinned so a later "simplify the predicate" edit cannot
    // flip the behaviour quietly.
    check('a conflict with our side deleted reads as a deletion', isDeletedCode('DU') === true)
    check('a renamed-by-us conflict also reads as a deletion', isDeletedCode('UD') === true)
    check('a both-modified conflict is not a deletion', isDeletedCode('UU') === false)
    check('an added-by-us conflict is not a deletion', isDeletedCode('AU') === false)
    check('an untracked file is not a deletion', isDeletedCode('??') === false)
    check('a missing code is not a deletion', isDeletedCode(null) === false && isDeletedCode('') === false)
  }

  {
    const state = { opened: [], threw: false, answer: true }
    const osCtx = {
      os: {
        openExternal: async url => {
          state.opened.push(url)
          if (state.threw) throw new Error('no shell')

          return state.answer
        }
      }
    }
    const opened = build(
      'openInBrowser',
      ['let ctxRef = null', open, 'return { openInBrowser, setCtx: next => { ctxRef = next } }'].join('\n')
    )

    if (opened) {
      const { openInBrowser, setCtx } = opened
      const sep = String.fromCharCode(92)

      setCtx(osCtx)
      const winRoot = ['D:', 'repo', 'ui'].join(sep) + sep

      check('a page opens on a Windows root', (await openInBrowser(winRoot, 'page.html')) === true)
      check(
        'the trailing separator is stripped',
        state.opened[0] === ['D:', 'repo', 'ui'].join(sep) + '/page.html',
        state.opened[0]
      )
      check('a file: URL is never used', !String(state.opened[0]).startsWith('file:'), state.opened[0])

      state.opened.length = 0
      await openInBrowser('/home/me/repo', 'a/b.html')
      check('a POSIX root is left alone', state.opened[0] === '/home/me/repo/a/b.html', state.opened[0])

      // Containment: the pane does the join itself, so it is the boundary that reaches the shell.
      state.opened.length = 0
      check('a parent segment is refused', (await openInBrowser('/repo', '../x.html')) === false)
      check('a backslash parent segment is refused',
        (await openInBrowser(['D:', 'repo'].join(sep), ['..', 'x.html'].join(sep))) === false)
      check('an absolute path is refused', (await openInBrowser('/repo', '/etc/x.html')) === false)
      check('a drive-qualified path is refused', (await openInBrowser(['D:', 'repo'].join(sep), 'C:/x.html')) === false)
      check('an empty root is refused', (await openInBrowser('', 'x.html')) === false)
      check('an empty path is refused', (await openInBrowser('/r', '')) === false)
      check('nothing reached the OS for a refused path', state.opened.length === 0, state.opened.join())

      setCtx(null)
      check('no OS door answers false', (await openInBrowser('/r', 'x.html')) === false)

      setCtx(osCtx)
      state.threw = true
      check('a throwing shell answers false', (await openInBrowser('/r', 'x.html')) === false)

      state.threw = false
      state.answer = false
      check('a refused open answers false', (await openInBrowser('/r', 'x.html')) === false)
    }
  }

  {
    let record = {}
    let written = null
    let atomValue = {}
    const prefs = build(
      'readPrefs / savePrefs',
      ['let store = null', prefsSrc, 'return { readPrefs, savePrefs, PREF_DEFAULTS, setStore: next => { store = next } }'].join('\n'),
      { console: { warn() {} }, atom: () => ({ get: () => atomValue, set: value => { atomValue = value } }) }
    )

    if (prefs) {
      prefs.setStore({
        get: (key, dflt) => ({ ...dflt, ...record }),
        set: (key, value) => {
          written = value
          // ctx.storage persists, so the next readPrefs() must see this write: savePrefs merges
          // over the stored record, and a store that forgets would hide a wipe.
          record = value
        }
      })

      check(
        'an absent record reads the default browser list',
        prefs.readPrefs().browserSuffixes === prefs.PREF_DEFAULTS.browserSuffixes,
        prefs.readPrefs().browserSuffixes
      )

      record = { browserSuffixes: '.php, .md' }
      check('a saved browser list is read back', prefs.readPrefs().browserSuffixes === '.php, .md', prefs.readPrefs().browserSuffixes)

      record = { browserSuffixes: 42 }
      check(
        'a non-string browser list falls back to the default',
        prefs.readPrefs().browserSuffixes === prefs.PREF_DEFAULTS.browserSuffixes,
        String(prefs.readPrefs().browserSuffixes)
      )

      record = { browserSuffixes: '' }
      check('clearing the browser list is allowed (every row to the editor)', prefs.readPrefs().browserSuffixes === '')

      record = {}
      check('the browser toggle defaults to on', prefs.readPrefs().browserOpen === true)
      record = { browserOpen: false }
      check('an off switch survives a read', prefs.readPrefs().browserOpen === false)
      record = { browserOpen: 'no' }
      check('a non-boolean toggle falls back to the default', prefs.readPrefs().browserOpen === true)

      // The editor choice is a closed set: the backend refuses anything else, so a junk
      // value must never leave the pane sending a door that does not exist.
      record = {}
      check('the editor choice defaults to auto', prefs.readPrefs().editor === prefs.PREF_DEFAULTS.editor, prefs.readPrefs().editor)
      record = { editor: 'vscode' }
      check('a saved editor choice is read back', prefs.readPrefs().editor === 'vscode', prefs.readPrefs().editor)
      record = { editor: 'visualstudio' }
      check('the Visual Studio choice is read back too',
            prefs.readPrefs().editor === 'visualstudio', prefs.readPrefs().editor)
      record = { editor: 'vim' }
      check('an unknown editor choice falls back to the default', prefs.readPrefs().editor === prefs.PREF_DEFAULTS.editor, prefs.readPrefs().editor)

      // `savePrefs` merges over the stored record: one field in must not wipe the rest.
      record = {}
      atomValue = {}
      const first = prefs.savePrefs({ browserSuffixes: '.xhtml', browserOpen: false })
      check('savePrefs persists the browser list', written && written.browserSuffixes === '.xhtml', String(written && written.browserSuffixes))
      check('savePrefs writes the toggle as a boolean', first.browserOpen === false, String(first.browserOpen))

      const partial = prefs.savePrefs({ pollSeconds: 30 })
      check('a partial save keeps the suffix list', partial.browserSuffixes === '.xhtml', partial.browserSuffixes)
      check('a partial save keeps the toggle off', partial.browserOpen === false, String(partial.browserOpen))
      check('a partial save applies its own field', partial.pollSeconds === 30, String(partial.pollSeconds))

      check('savePrefs keeps a valid editor choice', prefs.savePrefs({ editor: 'winc' }).editor === 'winc')
      check('savePrefs keeps the Visual Studio choice',
            prefs.savePrefs({ editor: 'visualstudio' }).editor === 'visualstudio',
            String(prefs.savePrefs({ editor: 'visualstudio' }).editor))
      check('savePrefs rejects an unknown editor choice',
            prefs.savePrefs({ editor: 'nope' }).editor === prefs.PREF_DEFAULTS.editor,
            String(prefs.savePrefs({ editor: 'nope' }).editor))

      const reset = prefs.savePrefs(prefs.PREF_DEFAULTS)
      check('the reset path still resets', reset.browserSuffixes === prefs.PREF_DEFAULTS.browserSuffixes && reset.browserOpen === true, reset.browserSuffixes)
      check('savePrefs never writes undefined', written && written.browserSuffixes === prefs.PREF_DEFAULTS.browserSuffixes)
    }
  }

  // Wiring, on comment-stripped source: a `// was: …` comment must not satisfy any of these.
  check(
    'the pane derives the list from the saved setting',
    code.includes('prefs.browserOpen ? parseSuffixes(prefs.browserSuffixes) : []')
  )
  check('the predicate takes its list as an argument', code.includes('function isBrowserFile(path, suffixes) {'))
  check('the predicate has no fail-open default', !code.includes('function isBrowserFile(path, suffixes ='))
  check(
    'both click paths read the derived list',
    (code.match(/isBrowserFile\(path, browserSuffixes\) && await openInBrowser\(repo, path\)/g) || []).length === 2
  )
  {
    // Per piece, inside the handler: assert the guard and the browser call live in the
    // changed-file row, without pinning one exact spelling that any reformat would red.
    const at = code.indexOf('const openItem = useCallback(')
    const openBody = at < 0 ? '' : code.slice(at, code.indexOf('}, [repo, base', at))

    check('the changed-file row is found for the wiring check', Boolean(openBody))
    check('the changed-file row guards on the deletion code', openBody.includes('isDeletedCode(code)'))
    check('the changed-file row keeps its browser door', openBody.includes('isBrowserFile(path, browserSuffixes)'))
    check('the changed-file row still calls the opener', openBody.includes('openInBrowser(repo, path)'))
  }
  {
    // The search tree lists whatever /files returns, and that answer keeps a tracked path deleted
    // from the work tree. The pane therefore subtracts the status-reported deletions before the
    // tree is built, or a deleted .html row promises the browser and opens nothing.
    const at = code.indexOf('const deletedPaths = useMemo(')
    const memo = at < 0 ? '' : code.slice(at, code.indexOf('const repoReady', at))

    check('the pane collects the deleted paths', Boolean(memo))
    check('the deleted set comes from the status codes', memo.includes('isDeletedCode(f.code)'))
    check('the tree drops those paths', code.includes('all.filter((p) => !deleted.has(p))'))
    check('the flat filtered list drops them too', code.includes('files.filter((p) => !deleted.has(p))'))
    check('both are fed to the tree widget', code.includes('deleted: deletedPaths'))
  }
  check(
    'both row tooltips read the same predicate as the click',
    code.includes("isBrowserFile(f.path, browserSuffixes) && !isDeletedCode(f.code) ? 'tip.openHtml'")
      && code.includes('const fileTip = (path) => (isBrowserFile(path, browserSuffixes)')
  )
  // The editor choice must reach the door that acts on it: a stored pref the request never
  // carries is a setting that does nothing.
  check(
    'both /open bodies carry the editor choice',
    (code.match(/await api\(route, \{ repo, path, cwd: base \|\| repo, editor: prefs\.editor \}\)/g) || []).length === 2
  )

  // The globals the slices inject must be armed by the shipped plugin, or the browser door is
  // dead in production while every behavioural test above still passes.
  check('register() arms the ctx the slices read', /register\(ctx\) \{[\s\S]*?ctxRef = ctx/.test(code))
  check('register() arms the prefs store', /register\(ctx\) \{[\s\S]*?store = /.test(code))

  check('the settings page edits the setting', code.includes('draft.browserSuffixes'))
  check('the settings page offers the toggle', code.includes('checked: Boolean(draft.browserOpen)'))
  check('the suffix box is disabled while the toggle is off', code.includes('disabled: !draft.browserOpen'))

  // Each bundle on its own: counting key names across the whole file lets one bundle carry a key
  // twice and the other none.
  {
    const enAt = source.indexOf('\n  en: {')
    const zh = enAt < 0 ? '' : source.slice(source.indexOf('  zh: {'), enAt)
    const en = enAt < 0 ? '' : source.slice(enAt)
    const has = (bundle, key) => new RegExp(`\\b${key}:`).test(bundle)

    for (const [label, bundle] of [['zh', zh], ['en', en]]) {
      check(
        `the ${label} bundle carries all three browser labels`,
        has(bundle, 'browserToggle') && has(bundle, 'browserLabel') && has(bundle, 'browserHint')
      )
    }
  }
}

/** The two copy buttons (changed-file rows and the search tree) reveal from React state, so the
 *  hit area follows the fade. A CSS-only reveal is what silently broke them: `group-hover:` is not
 *  an emitted utility for a plugin, so the button looked right, faded in, and never took a click
 *  (the row underneath opened the file instead). */
function gitopsCopyChecks() {
  console.log('\n[logic] git-ops · copy button (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const stateDriven = [...source.matchAll(/pointerEvents: show \|\| copied \? 'auto' : 'none'/g)].length
  const hoverFeeds = [...source.matchAll(/onMouseEnter: \(\) => setHovered\(/g)].length
  const sharedButtons = [...source.matchAll(/jsx\(CopyPathButton, \{/g)].length

  check('the shared copy button takes its hit area from state', stateDriven === 1, `found ${stateDriven}`)
  check('both lists render the shared copy button', sharedButtons === 2, `found ${sharedButtons}`)
  check('both rows feed that state on hover', hoverFeeds === 2, `found ${hoverFeeds}`)
  check('directory rows reveal the copy button too',
    source.includes('const showCopy = hovered === it.path') && !source.includes('!it.isDir && hovered'))
  check('a click answers with a copied state that reverts',
    source.includes('children: copied ? jsx(CheckIcon, {}) : jsx(CopyIcon, {})')
      && /const COPIED_MS = \d+/.test(source))
  check(
    'no copy button relies on a CSS-only reveal',
    !/opacity-0[^']*group-hover/.test(source),
    'a group-hover reveal is dead in the app'
  )
  check(
    'copyPath still writes through the SDK clipboard helper',
    /function copyPath\(path\)[\s\S]{0,300}writeClipboardText\(path\)/.test(source)
  )
}

// ── 2f-2. git-ops · the file-search expand/collapse animation (shipped source) ─
/**
 * The search panel stays mounted and toggles through `data-open`: its wrapper's grid row
 * transitions between 0fr and 1fr, so both directions follow the content's own height (no
 * max-height guess) and a re-toggle mid-way reverses from where it is. Closed also hides the
 * subtree from focus and the accessibility tree (visibility, delayed until the close
 * transition ends) and pulls back the flex gap a zero-height wrapper would add (the pane's
 * gap-2 = 0.5rem), so the closed layout matches a wrapper that was absent.
 * prefers-reduced-motion turns both transitions off. The stylesheet is injected by
 * register() under one id and removed on dispose — a <style> is not a registered
 * contribution, so disabling the plugin has to take it out itself.
 */
function gitopsSearchExpandChecks() {
  console.log('\n[logic] git-ops · search expand/collapse animation (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  // Resolve the `${EASE}` interpolation before slicing rules: its `}` would otherwise end
  // the rule regex early.
  const css = (/const CSS = `([\s\S]*?)`/.exec(source)?.[1] ?? '').replace(/\$\{[^}]*\}/g, 'ease')
  const closedRule = /\.gitops-search-body \{([^}]*)\}/.exec(css)?.[1] ?? ''
  const openRule = /\.gitops-search-body\[data-open='true'\] \{([^}]*)\}/.exec(css)?.[1] ?? ''
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{\s*([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''

  check(
    'the closed wrapper is a zero-row grid that transitions the row',
    closedRule.includes('display: grid;') &&
      closedRule.includes('grid-template-rows: 0fr;') &&
      closedRule.includes('grid-template-rows 180ms')
  )
  check(
    'the open state grows the row to the content height and fades in',
    openRule.includes('grid-template-rows: 1fr;') &&
      openRule.includes('opacity: 1;') &&
      openRule.includes('grid-template-rows 180ms')
  )
  check(
    'closed hides the subtree from focus/a11y only after the close transition',
    closedRule.includes('visibility: hidden;') &&
      closedRule.includes('visibility 0s linear 180ms') &&
      openRule.includes('visibility: visible;') &&
      openRule.includes('visibility 0s;')
  )
  check(
    'closed pulls back the flex gap a zero-height wrapper would add',
    closedRule.includes('margin-top: -0.5rem;') &&
      closedRule.includes('margin-top 180ms') &&
      openRule.includes('margin-top: 0;')
  )
  check(
    'the clipping child collapses to zero (min-height 0 + overflow hidden)',
    /\.gitops-search-body > \* \{[^}]*min-height: 0;[^}]*overflow: hidden;/.test(css)
  )
  check(
    'prefers-reduced-motion turns the transitions off in both states',
    reduced.includes('.gitops-search-body,') &&
      reduced.includes(".gitops-search-body[data-open='true']") &&
      reduced.includes('transition: none;')
  )
  check(
    'the panel stays mounted and toggles through data-open',
    source.includes("className: 'gitops-search-body shrink-0'") &&
      source.includes("'data-open': searchOpen ? 'true' : 'false'") &&
      !/searchOpen\s*\n\s*\? jsx\('div'/.test(source)
  )
  check(
    'the clip child takes no padding; the padding sits one level deeper',
    /children: jsx\('div', \{\s*\n\s*className: 'min-h-0 overflow-hidden',/.test(source) &&
      /children: jsxs\('div', \{ className: 'flex flex-col gap-1 px-0\.5 pb-1'/.test(source)
  )
  check(
    'the toggle chevron rotates with the state',
    source.includes("transform: searchOpen ? 'rotate(90deg)' : 'rotate(0deg)'")
  )
  check(
    'register injects the stylesheet under a stable id and removes it on dispose',
    source.includes("const STYLE_ID = 'git-ops-css'") &&
      source.includes('getElementById(STYLE_ID)') &&
      source.indexOf('injectCss(ctx)', source.indexOf('register(ctx) {')) > -1 &&
      source.includes('ctx.onDispose(() => { style.remove() })')
  )
}

// ── 2g. git-ops · the pane's two loops (shipped source) ──────────────────────
/**
 * Two things the pane must not do: scan one workspace twice (a workspace switch used to trigger
 * it — a second /repos round plus its /status, each a git spawn per repo) and keep polling
 * `git status` while the pane itself is not on screen (a keep-alive pane stays MOUNTED behind
 * another tab while the window is visible). Both are driven from the file itself: the mount
 * effect runs under a mini React scheduler (dep comparison, microtask batching) against a fake
 * backend, and the poll effect is called with the visibility gate off and on.
 */
async function gitopsPaneLoopChecks() {
  console.log('\n[logic] git-ops · pane loops (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const sliceFrom = (from) => {
    const tail = source.indexOf('\n  }, [', from)
    return tail < 0 ? null : source.slice(from + 1, source.indexOf('\n', tail + 1) + 1)
  }
  const mountAt = source.indexOf('\n  useEffect(() => {\n    let cancelled = false\n    void (async () => {')
  const pollAt = source.indexOf('\n  useEffect(() => {\n    if (!repo || busy')
  const mount = mountAt < 0 ? null : sliceFrom(mountAt)
  const poll = pollAt < 0 ? null : sliceFrom(pollAt)
  if (!mount || !poll) {
    fail('could not extract the pane mount / poll effects')

    return
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  // The mount effect's own deps must not name the data the effect clears: a workspace switch
  // clears `repos` and moves `base` in the same batch, so a guard on either re-runs for the
  // tree it just started scanning.
  const deps = mount.slice(mount.lastIndexOf('}, ['))
  check('the mount effect is not keyed on repos.length or base', !/repos\.length|\bbase\b/.test(deps), deps.trim())

  const S = { workspace: '', repos: [], status: 'none', statusError: '', picked: [], repo: '', diff: null, message: '' }
  let dirty = false
  let queued = false
  let inflight = 0
  let sessionCwd = 'C:/ws/one'
  let props = { cwd: 'C:/ws/one', sessionKey: 's1', sessionId: 's1' }
  let scans = 0
  let registered = null
  let prevDeps = null
  let cleanup = null

  const mk = (key) => (value) => {
    const next = typeof value === 'function' ? value(S[key]) : value
    if (JSON.stringify(next) === JSON.stringify(S[key])) return
    S[key] = next
    dirty = true
    if (!queued) { queued = true; queueMicrotask(flush) }
  }
  const setters = {
    setWorkspace: mk('workspace'), setStatus: mk('status'), setStatusError: mk('statusError'),
    setPicked: mk('picked'), setRepos: mk('repos'), setRepo: mk('repo'),
    setDiff: mk('diff'), setMessage: mk('message')
  }
  const scan = async (root) => {
    scans += 1
    inflight += 1
    await sleep(5)
    inflight -= 1
    setters.setRepos([{ path: root, kind: 'main' }])
    setters.setRepo(root)
  }
  const infoCwds = new Map()
  const host = {
    request: async (method, params) => {
      await sleep(1)
      return { cwd: infoCwds.has(params.session_id) ? infoCwds.get(params.session_id) : sessionCwd }
    }
  }
  const cwdCache = { current: new Map() }
  const loadedFor = { current: '' }
  // The picker's hand-picked project: one state the effect and the label both read.
  let manualVal = null
  const lastSession = { current: 's1' }
  const setManual = (value) => {
    if (value === manualVal) return
    manualVal = value
    dirty = true
    if (!queued) { queued = true; queueMicrotask(flush) }
  }
  const paneStatus = { set() {} }
  const useEffect = (cb, depsArr) => { registered = { cb, deps: depsArr } }
  const render = new Function(
    'cwd', 'sessionKey', 'sessionId', 'scan', 'base', 'repos', 'loadedFor', 'cwdCache', 'host',
    'setWorkspace', 'setStatus', 'setStatusError', 'setPicked', 'setRepos', 'setRepo', 'setDiff',
    'setMessage', '$paneStatus', 'useEffect', 'console',
    'manual', 'lastSession', 'setManual',
    `${mount}\n;return null`)

  const renderOnce = () => {
    registered = null
    render(props.cwd, props.sessionKey, props.sessionId, scan, S.workspace || props.cwd, S.repos,
      loadedFor, cwdCache, host, setters.setWorkspace, setters.setStatus, setters.setStatusError,
      setters.setPicked, setters.setRepos, setters.setRepo, setters.setDiff, setters.setMessage,
      paneStatus, useEffect, { warn() {} },
      manualVal, lastSession, setManual)
    if (!registered) return
    const next = registered.deps
    const changed = !prevDeps || next.length !== prevDeps.length
      || next.some((dep, i) => !Object.is(dep, prevDeps[i]))
    prevDeps = next
    if (!changed) return
    if (cleanup) cleanup()
    cleanup = registered.cb() ?? undefined
  }
  async function flush() {
    while (dirty) { dirty = false; renderOnce() }
    queued = false
    if (dirty && !queued) { queued = true; queueMicrotask(flush) }
  }
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      await sleep(5)
      if (!dirty && !queued && inflight === 0 && i > 3) break
    }
  }
  const wake = () => { dirty = true; queued = true; queueMicrotask(flush) }

  wake()
  await settle()
  const afterMount = scans
  sessionCwd = 'C:/ws/two'          // a session whose workspace is a DIFFERENT tree
  props = { cwd: 'C:/ws/one', sessionKey: 's2', sessionId: 's2' }
  wake()
  await settle()
  const afterSwitch = scans - afterMount
  props = { cwd: 'C:/ws/one', sessionKey: 's3', sessionId: 's3' }
  wake()
  await settle()
  const afterSame = scans - afterMount - afterSwitch

  check('the first mount scans once', afterMount === 1, `mount=${afterMount}`)
  check('a workspace switch scans ONCE, not twice', afterSwitch === 1, `switch=${afterSwitch}`)
  check('a session switch inside one workspace keeps the data', afterSame === 0, `same=${afterSame}`)

  // 手选项目：选一个 Hermes 项目只扫它的目录；切对话即丢掉手选、跟随这次对话的 workspace。
  const pickedPath = 'C:/proj/two'
  manualVal = { id: 'p2', name: 'Two', path: pickedPath }
  wake()
  await settle()
  const afterPick = scans - afterMount - afterSwitch - afterSame
  const pickedTarget = S.workspace
  sessionCwd = 'C:/ws/three'
  props = { cwd: 'C:/ws/one', sessionKey: 's4', sessionId: 's4' }
  wake()
  await settle()
  const afterSession = scans - afterMount - afterSwitch - afterSame - afterPick
  check('a hand-picked project scans its path once', afterPick === 1 && pickedTarget === pickedPath,
    `pick=${afterPick} target=${pickedTarget}`)
  check('a conversation switch drops the pick and follows the chat workspace once',
    afterSession === 1 && S.workspace === 'C:/ws/three' && manualVal === null,
    `session=${afterSession} workspace=${S.workspace} manual=${JSON.stringify(manualVal)}`)

  // 同一会话换工作区（改目录 / agent 迁移）：旧的 cwdCache 不能压过实时 cwd，否则面板停在旧项目。
  infoCwds.set('s4', 'C:/ws/four')
  props = { cwd: 'C:/ws/four', sessionKey: 's4', sessionId: 's4' }
  wake()
  await settle()
  const afterMove = scans - afterMount - afterSwitch - afterSame - afterPick - afterSession
  check('a focused session whose workspace moved follows the new cwd',
    afterMove === 1 && S.workspace === 'C:/ws/four', `move=${afterMove} workspace=${S.workspace}`)

  // 切到没有工作区的会话（detached）：core 在 cwd 里保留上一个会话的路径，session.info 的空 cwd
  // 必须清掉面板，而不是继续显示刚离开的项目。
  infoCwds.set('s5', '')
  props = { cwd: 'C:/ws/four', sessionKey: 's5', sessionId: 's5' }
  wake()
  await settle()
  check('a detached chat clears the previous project', S.workspace === '',
    `workspace=${S.workspace}`)

  // Poll gate: a hidden pane schedules nothing and asks git for nothing; a visible one runs its
  // first tick at once. The module's own scopedTimeout/statusSig are replaced by stubs.
  const pollRun = (paneVisible) => {
    const state = { timers: 0, calls: 0 }
    const refresh = async () => { state.calls += 1; return { branch: 'main', files: [], sig: 's' } }
    const scopedTimeout = () => { state.timers += 1; return () => {} }
    const run = new Function(
      'repo', 'base', 'busy', 'paneVisible', 'pollMs', 'refresh', 'document', 'scopedTimeout',
      'refreshedAt', 'SELF_REFRESH_MS', 'statusSig', 'console', 'useEffect',
      `${poll}\n;return null`)
    let captured = null
    run('C:/w/repo', 'C:/w', '', paneVisible, 5000, refresh,
      { visibilityState: 'visible' }, scopedTimeout, { current: 0 }, 1500, (st) => st.sig,
      { warn() {} }, (cb, depsArr) => { captured = { cb, deps: depsArr } })
    const out = captured ? captured.cb() : undefined

    return { out, state }
  }
  {
    const hidden = pollRun(false)
    check('a hidden pane schedules no poll timer', hidden.state.timers === 0, `timers=${hidden.state.timers}`)
    check('a hidden pane asks git for nothing', hidden.state.calls === 0, `calls=${hidden.state.calls}`)
    check('a hidden pane leaves no effect cleanup', hidden.out === undefined)
  }
  {
    const shown = pollRun(true)
    await sleep(10)
    check('a visible pane polls at once', shown.state.calls === 1, `calls=${shown.state.calls}`)
    check('a visible pane re-arms its timer', shown.state.timers >= 1, `timers=${shown.state.timers}`)
  }
  // An older desktop has no paneVisibility door: the chip's atom is then false, so the gate
  // must fall back to visible or every poll would be off for good.
  check('the poll gate falls back to visible on an older host',
    /useValue\(PANE_VISIBLE\) \|\| typeof host\.paneVisibility !== 'function'/.test(source))
}

// ── 2g-2. git-ops · newest-answer ownership for scan / refresh / project list ──
/**
 * The pane must only paint the NEWEST answer. A /repos walk for the chat you already
 * switched away from can answer after the new chat's scan (a big tree takes seconds) and
 * used to repaint the previous project's repo list and selected repo under the new chat —
 * the poll then followed that stale repo until the next switch. `scan` and `refresh` carry
 * a sequence, `loadProjects` its own, and a superseded answer writes nothing. Driven from
 * the shipped source with a fake api whose latency is per workspace.
 */
async function gitopsScanOwnershipChecks() {
  console.log('\n[logic] git-ops · newest-answer ownership (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const sliceDecl = (start, endMark) => {
    const at = source.indexOf(start)

    if (at < 0) {
      return null
    }

    const end = source.indexOf(endMark, at)

    return end < 0 ? null : source.slice(at, end + endMark.length)
  }
  const refreshSrc = sliceDecl('  const refresh = useCallback(async (target, at, resetPicked = false, token = null) => {', '\n  }, [])\n')
  const scanSrc = sliceDecl('  const scan = useCallback(async (root, fresh = false) => {', '\n  }, [prefs.scanDepth, refresh])\n')
  const projectsSrc = sliceDecl('  const loadProjects = useCallback(async (at) => {', '\n  }, [])\n')

  if (!refreshSrc || !scanSrc || !projectsSrc) {
    fail('could not extract refresh / scan / loadProjects from the plugin source')

    return
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const build = ({ repoDelays = {}, projectDelays = {} } = {}) => {
    const S = { status: null, statusError: '', picked: [], repos: [], repo: '', busy: '',
      projects: [], projectOwner: 'stale' }
    const refs = { refreshedAt: { current: 0 }, lastSig: { current: '' }, scanSeq: { current: 0 },
      projectsSeq: { current: 0 } }
    const logs = []
    const api = async (url) => {
      logs.push(url)

      if (url.startsWith('/repos?')) {
        const roots = decodeURIComponent(/roots=([^&]+)/.exec(url)[1])
        await sleep(repoDelays[roots] ?? 1)

        return { repos: [{ path: roots, kind: 'main', parent: '', branch: 'main',
          upstream: '', ahead: 0, behind: 0, dirty: 0 }] }
      }

      if (url.startsWith('/status?')) {
        const repo = decodeURIComponent(/repo=([^&]+)/.exec(url)[1])
        await sleep(1)

        return { path: repo, branch: 'main', upstream: '', ahead: 0, behind: 0, files: [],
          sig: `sig:${repo}` }
      }

      if (url.startsWith('/projects')) {
        const match = /path=([^&]+)/.exec(url)
        const path = match ? decodeURIComponent(match[1]) : ''
        await sleep(projectDelays[path] ?? 1)

        return { projects: [{ id: `id:${path}`, name: path, path, folders: [path] }],
          active_id: path ? `id:${path}` : '' }
      }

      throw new Error(`unexpected api ${url}`)
    }
    const setter = (key) => (value) => {
      S[key] = typeof value === 'function' ? value(S[key]) : value
    }
    const apiObj = new Function(
      'api', 'enc', 'prefs', 'clampInt', 'DEPTH_MIN', 'DEPTH_MAX', 'PREF_DEFAULTS',
      'longestPath', 'normPath', 'statusSig', 'foldRow', 'refreshedAt', 'lastSig', 'scanSeq',
      'setStatus', 'setStatusError', 'setPicked', 'setRepos', 'setRepo', '$paneStatus',
      'setBusy', 'projectsSeq', 'setProjects', 'setProjectOwner', 'useCallback', 'console',
      `${refreshSrc}\n${scanSrc}\n${projectsSrc}\nreturn { refresh, scan, loadProjects }`
    )(
      api, encodeURIComponent, { scanDepth: 6 },
      (value, min, max, fallback) => {
        const n = Math.round(Number(value))

        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
      },
      1, 8, { scanDepth: 6 },
      (paths, at) => {
        const target = String(at || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        let match = ''

        for (const raw of paths) {
          const path = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

          if (path && (target === path || target.startsWith(path + '/')) && path.length > match.length) {
            match = path
          }
        }

        return match
      },
      (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
      (st) => st.sig || `${st.head || ''}|${(st.files || []).length}`,
      (row, st) => ({ ...row, branch: st.branch, upstream: st.upstream, ahead: st.ahead,
        behind: st.behind, dirty: (st.files || []).length }),
      refs.refreshedAt, refs.lastSig, refs.scanSeq,
      setter('status'), setter('statusError'), setter('picked'), setter('repos'), setter('repo'),
      { set() {} },
      setter('busy'), refs.projectsSeq, setter('projects'), setter('projectOwner'),
      (fn) => fn, { warn() {} }
    )

    return { S, logs, refs, ...apiObj }
  }

  // 慢的旧扫描不能覆盖新项目：切走的那次 /repos 晚到后，repos/repo 必须仍停在新项目上。
  {
    const p = build({ repoDelays: { '/w/old': 120, '/w/new': 1 } })
    const stale = p.scan('/w/old')
    await sleep(10)
    await p.scan('/w/new')
    await stale
    check('a superseded scan writes nothing after the new project painted',
      p.S.repo === '/w/new' && p.S.repos.length === 1 && p.S.repos[0].path === '/w/new',
      `repo=${p.S.repo} repos=${JSON.stringify(p.S.repos.map((r) => r.path))}`)
    check('busy ends empty after a superseded scan settles', p.S.busy === '', `busy=${p.S.busy}`)
  }

  // scan 发给 refresh 的代次：跨了代次的 /status 答案不得写状态。
  {
    const p = build()
    p.refs.scanSeq.current = 1
    const stale = p.refresh('/w/a', '/w/a', true, 1)
    p.refs.scanSeq.current = 2
    const res = await stale
    check('a refresh superseded while its /status was in flight writes no status',
      res === null && p.S.status === null && p.S.statusError === '',
      `res=${JSON.stringify(res)} status=${JSON.stringify(p.S.status)}`)
  }

  // 项目表同样以最新请求为准：快的旧回复不能把 owner 盖回去。
  {
    const p = build({ projectDelays: { '/w/old': 80, '/w/new': 1 } })
    const stale = p.loadProjects('/w/old')
    await sleep(10)
    await p.loadProjects('/w/new')
    await stale
    check('a superseded project-list read does not overwrite the newer owner',
      p.S.projectOwner === 'id:/w/new', `owner=${p.S.projectOwner}`)
  }
}

// ── 2e. bubble-layout: the injected CSS contract + fill preferences ─────────
function bubbleLayoutChecks() {
  console.log('\n[logic] bubble-layout · injected CSS contract + fill preferences')

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'src', 'bubble-layout.js'), 'utf8')
  const block = extract(source, ['const SCOPE =', 'const MUTED ='])

  if (!block) {
    fail('could not extract the prefs + CSS builder from the source')

    return
  }

  // `atom` is stubbed with a mutable atom; `store` is injected through setStore.
  const api = new Function('atom', `${block}\nreturn { buildCss, bubbleFill, prefs, readPrefsFrom, savePrefs, PREF_DEFAULTS, normalizeColor, $prefs, stampNewest, groupBatchEffect, stripStampsIn, setStore: s => { store = s } }`)(
    initial => {
      let value = initial

      return { get: () => value, set: next => { value = next }, subscribe: () => () => {} }
    }
  )
  const browserApi = new Function('atom', 'CSS', `${block}\nreturn { normalizeColor, buildCss, PREF_DEFAULTS }`)(
    initial => ({ get: () => initial, set: () => {}, subscribe: () => () => {} }),
    { supports: (prop, value) => /^#[0-9a-f]{6}$/i.test(value) || value === 'red' }
  )
  const storeData = {}
  api.setStore({
    get: (key, fallback) => (key in storeData ? storeData[key] : fallback),
    set: (key, value) => { storeData[key] = value }
  })

  const defaults = api.PREF_DEFAULTS
  const css = api.buildCss(defaults)
  const selectors = css
    .split('\n')
    .filter(line => line.trim().endsWith('{'))
    .map(line => line.trim())
  // The base bubble rule (not its :hover variant) — the surface claims read from it.
  const bubbleRule = /\.composer-human-message:not\(\[data-hud-shell\] \*\):not\(\[data-slot='aui_edit-composer-root'\] \*\) \{([^}]*)\}/.exec(css)?.[1] ?? ''
  const PORTAL_BASE = 'var(--portal-conversation-fill, var(--ui-chat-bubble-background))'
  const DEFAULT_FILL =
    `color-mix(in srgb, color-mix(in srgb, var(--ui-accent) ${defaults.accentStrength}%, ${PORTAL_BASE}) var(--user-bubble-keep, 100%), transparent)`
  const PLAIN_FILL = `color-mix(in srgb, ${PORTAL_BASE} var(--user-bubble-keep, 100%), transparent)`

  // ── style element + settings wiring (static) ───────────────────────────────
  check('style element id is stable', source.includes("const STYLE_ID = 'bubble-layout-css'"))
  check('the style element is reused by id, not duplicated', source.includes('getElementById(STYLE_ID)'))
  check('the created style element carries the stable id', source.includes('style.id = STYLE_ID'))
  check('the stylesheet follows the prefs atom', source.includes('style.textContent = buildCss(prefs())'))
  check(
    'the prefs subscription rewrites the live stylesheet',
    /\$prefs\.subscribe\(\(\) => \{[\s\S]*?style\.textContent = buildCss\(prefs\(\)\)/.test(source)
  )
  check('rules are removed on dispose', /onDispose\(\(\) => \{[\s\S]*?style\.remove\(\)/.test(source))
  check('dispose unsubscribes first', /onDispose\(\(\) => \{[\s\S]*?unsubscribe\(\)[\s\S]*?style\.remove\(\)/.test(source))
  check('register reads stored prefs into the atom', source.includes('$prefs.set(readPrefs())'))
  check(
    'the module exports its knobs block instead of registering a page',
    source.includes('settings: SettingsPage,') && !source.includes('ctx.registerSettingsPage(')
  )
  check(
    'settings page is i18n-driven through the veneer namespace',
    source.includes('usePluginI18n(VENEER_ID)') && source.includes("const VENEER_ID = 'veneer'") && source.includes('messages: MESSAGES') && !source.includes('ctx.i18n.register(')
  )
  check(
    'settings page edits every fill knob and saves through savePrefs',
    ["colourField('bubbleColor'", "percentField('accentStrength'", "colourField('overlayColor'", "percentField("].every(part => source.includes(part)) &&
      source.includes("'overlayStrength'") &&
      /setDraft\(savePrefs\(draft\)\)/.test(source)
  )
  check(
    'settings page exposes the entry animation knobs',
    stripJsComments(source).includes("numberField('enterMs'") &&
      stripJsComments(source).includes("'enterOffsetPx'") &&
      stripJsComments(source).includes("easingField('enterEasing'") &&
      stripJsComments(source).includes('ENTER_EASINGS.map(')
  )

  // ── scope ─────────────────────────────────────────────────────────────────
  // Scope: portal shell only, transcript column, never the HUD band. No !important:
  // core's portal rules are unlayered, so the extra ancestor + :not() is what wins.
  check(
    'every rule sits in the portal transcript column',
    selectors.length > 0 &&
      selectors.every(sel => sel.startsWith(":root[data-shell='portal'] [data-slot='aui_thread-content']"))
  )
  check(
    'every rule excludes the HUD band',
    selectors.every(sel => sel.includes(':not([data-hud-shell] *)'))
  )
  check('no !important in the stylesheet', !css.includes('!important'))

  // ── geometry / alignment ──────────────────────────────────────────────────
  check(
    'user bubble wrapper fills the column',
    /\[data-slot='aui_user-bubble-actions'\][^{]*\{[^}]*width: 100%;[^}]*max-width: none;[^}]*align-self: stretch;[^}]*\}/.test(
      css
    )
  )
  check('bubble text is explicitly left-aligned', bubbleRule.includes('text-align: left;'))
  check(
    'assistant markdown is explicitly left-aligned',
    /\[data-slot='aui_assistant-message-content'\][^{]*\.aui-md \{[^}]*text-align: left;[^}]*\}/.test(css)
  )

  // ── surface + metrics: the classic shell bubble (USER_BUBBLE_BASE_CLASS) ──
  check(
    'bubble radius is the classic rounded-xl token',
    bubbleRule.includes('border-radius: calc(var(--radius-scalar) * 1rem);')
  )
  check(
    'bubble padding is the classic px-3 py-2 pr-9 box',
    bubbleRule.includes('padding: 0.5rem 2.25rem 0.5rem 0.75rem;')
  )
  check(
    'default bubble fill mixes the accent at the default strength over the new UI bubble fill',
    bubbleRule.includes(`background-color: ${DEFAULT_FILL};`)
  )
  check(
    'fill does not take --dt-user-bubble (would apply the transparency lever twice)',
    !css.includes('--dt-user-bubble')
  )
  check('bubble border is the classic tertiary stroke', bubbleRule.includes('border-color: var(--ui-stroke-tertiary);'))
  check(
    'bubble ink is the classic 95% foreground',
    bubbleRule.includes('color: color-mix(in oklab, var(--dt-foreground) 95%, transparent);')
  )
  check('bubble line height is the classic 1.5', bubbleRule.includes('line-height: 1.5;'))
  check(
    'bubble hover border is the classic secondary stroke',
    /[.\s]composer-human-message:not\(\[data-hud-shell\] \*\):not\(\[data-slot='aui_edit-composer-root'\] \*\):hover \{[^}]*border-color: var\(--ui-stroke-secondary\);[^}]*\}/.test(
      css
    )
  )
  check(
    'the hover time/restore tail moves inside the bubble corner',
    /\[data-slot='aui_user-bubble-tail'\][^{]*\{[^}]*inset: auto 0\.5rem 0\.5rem auto;[^}]*\}/.test(css)
  )
  check(
    'the tail plate carries the same fill as the bubble',
    css.split(`background-color: ${DEFAULT_FILL};`).length - 1 === 2
  )
  check(
    'attachments follow the bubble width and start edge',
    /\[data-slot='aui_user-message-attachments'\][^{]*\{[^}]*width: 100%;[^}]*max-width: none;[^}]*align-self: stretch;[^}]*justify-content: flex-start;[^}]*text-align: left;[^}]*\}/.test(
      css
    )
  )
  check(
    'embedded images in attachments start-align too',
    /\[data-slot='aui_user-message-attachments'\][^{]*\[data-slot='aui_embedded-images'\][^{]*\{[^}]*justify-content: flex-start;[^}]*\}/.test(
      css
    )
  )

  // ── fill preferences: base colour, accent strength, overlay colour + strength ─
  check(
    'defaults: blank base, 2% accent, blank overlay, 15% overlay strength',
    defaults.bubbleColor === '' &&
      defaults.accentStrength === 2 &&
      defaults.overlayColor === '' &&
      defaults.overlayStrength === 15
  )
  check(
    'entry animation defaults: 260ms, 10px rise, snap easing',
    defaults.enterMs === 260 && defaults.enterOffsetPx === 10 && defaults.enterEasing === 'snap'
  )
  check('an empty record reads as the defaults', JSON.stringify(api.readPrefsFrom({})) === JSON.stringify(defaults))
  check('accentStrength 0 removes the accent mix entirely', api.bubbleFill({ ...defaults, accentStrength: 0 }) === PLAIN_FILL)
  check(
    'accentStrength changes the accent percentage',
    api.bubbleFill({ ...defaults, accentStrength: 40 }) ===
      `color-mix(in srgb, color-mix(in srgb, var(--ui-accent) 40%, ${PORTAL_BASE}) var(--user-bubble-keep, 100%), transparent)`
  )
  check(
    'a custom base colour leads the mix (accentStrength 0)',
    api.bubbleFill({ ...defaults, bubbleColor: '#112233', accentStrength: 0 }) ===
      'color-mix(in srgb, #112233 var(--user-bubble-keep, 100%), transparent)'
  )
  check(
    'a custom base colour is the base the accent mixes into',
    api.bubbleFill({ ...defaults, bubbleColor: '#112233', accentStrength: 20, overlayColor: '', overlayStrength: 0 }) ===
      'color-mix(in srgb, color-mix(in srgb, var(--ui-accent) 20%, #112233) var(--user-bubble-keep, 100%), transparent)'
  )
  check(
    'an overlay colour mixes over the accent result at its own strength',
    api.bubbleFill({ bubbleColor: '#101010', accentStrength: 10, overlayColor: '#ffffff', overlayStrength: 5 }) ===
      'color-mix(in srgb, color-mix(in srgb, #ffffff 5%, color-mix(in srgb, var(--ui-accent) 10%, #101010)) var(--user-bubble-keep, 100%), transparent)'
  )
  check(
    'a blank overlay colour is ignored whatever its strength',
    api.bubbleFill({ ...defaults, accentStrength: 0, overlayColor: '', overlayStrength: 80 }) === PLAIN_FILL
  )
  check(
    'overlayStrength 0 disables a set overlay colour',
    api.bubbleFill({ ...defaults, accentStrength: 0, overlayColor: '#ff0000', overlayStrength: 0 }) === PLAIN_FILL
  )
  check('accentStrength clamps high and low', api.readPrefsFrom({ accentStrength: 999 }).accentStrength === 100 && api.readPrefsFrom({ accentStrength: -5 }).accentStrength === 0)
  check('a numeric string is parsed', api.readPrefsFrom({ accentStrength: '40' }).accentStrength === 40)
  check('an unparsable strength falls back to the default', api.readPrefsFrom({ accentStrength: 'abc' }).accentStrength === 2)
  check('overlayStrength clamps too', api.readPrefsFrom({ overlayStrength: 999 }).overlayStrength === 100)
  check('a valid base hex colour survives (trimmed)', api.readPrefsFrom({ bubbleColor: ' #1f6feb ' }).bubbleColor === '#1f6feb')
  check('a valid overlay rgb() colour survives', api.readPrefsFrom({ overlayColor: 'rgba(255, 255, 255, 0.08)' }).overlayColor === 'rgba(255, 255, 255, 0.08)')
  check('a non-string colour falls back to blank', api.readPrefsFrom({ bubbleColor: 7, overlayColor: [] }).bubbleColor === '' && api.readPrefsFrom({ overlayColor: [] }).overlayColor === '')
  check(
    'a declaration-breaking colour is refused on both fields',
    api.readPrefsFrom({ bubbleColor: 'red; } body { display: none' }).bubbleColor === '' &&
      api.readPrefsFrom({ overlayColor: '#fff\n} body{' }).overlayColor === ''
  )
  check('an over-long colour is refused', api.readPrefsFrom({ bubbleColor: '#1f6feb'.repeat(30) }).bubbleColor === '')
  check('a non-colour word is refused', api.readPrefsFrom({ overlayColor: 'not a colour' }).overlayColor === '')
  check(
    'refused colours fall back to the exact default stylesheet',
    api.buildCss({ bubbleColor: 'red; } body{display:none', overlayColor: 'x;}' }) === css
  )
  check(
    'clearing a strength input falls back to the default, not 0',
    api.readPrefsFrom({ accentStrength: '', overlayStrength: '   ' }).accentStrength === defaults.accentStrength &&
      api.readPrefsFrom({ accentStrength: '', overlayStrength: '   ' }).overlayStrength === defaults.overlayStrength
  )
  check(
    'null / false strengths fall back to the default',
    api.readPrefsFrom({ accentStrength: null, overlayStrength: false }).accentStrength === defaults.accentStrength &&
      api.readPrefsFrom({ accentStrength: null, overlayStrength: false }).overlayStrength === defaults.overlayStrength
  )
  check(
    'the browser CSS.supports branch is the one that rejects a non-colour word',
    browserApi.normalizeColor('banana') === '' &&
      browserApi.normalizeColor('#112233') === '#112233' &&
      browserApi.normalizeColor('red') === 'red'
  )
  check(
    'the inline edit bubble is excluded from the bubble restyle',
    css.includes(":not([data-slot='aui_edit-composer-root'] *)")
  )

  // ── entry animation: newest turn only ─────────────────────────────────────
  const enterSelector = css
    .split('\n')
    .find(
      line =>
        line.includes('.composer-human-message') &&
        line.includes('[data-bubble-layout-newest]') &&
        line.trim().endsWith('{')
    )

  check(
    'the entry animation targets only the stamped newest message group',
    css.includes("[data-slot='aui_message-group'][data-bubble-layout-newest]") &&
      Boolean(enterSelector) &&
      enterSelector.startsWith(":root[data-shell='portal'] [data-slot='aui_thread-content']") &&
      enterSelector.includes(':not([data-hud-shell] *)')
  )
  check(
    'no :has() / :nth-last-child(… of …) selector is shipped (measured 20-30ms style recalc per mutation)',
    !css.includes(':has(') && !css.includes(':nth-last-child(')
  )
  const stripped = stripJsComments(source)
  check(
    'the newest row is stamped from a MutationObserver microtask and cleared on dispose',
    stripped.includes('new MutationObserver(') &&
      stripped.includes('newest.setAttribute(NEWEST_ATTR') &&
      stripped.includes('previous.removeAttribute(NEWEST_ATTR)') &&
      /observer\?\.disconnect\(\)[\s\S]*?removeAttribute\(NEWEST_ATTR\)/.test(stripped)
  )
  check(
    'the stamp is a difference write (an unchanged, still-stamped newest row is never re-stamped)',
    stripped.includes('if (newest !== previous && animate) {') === false &&
      stripped.includes('if (animate && (newest !== previous || newest.getAttribute(NEWEST_ATTR) === null)) {') &&
      stripped.includes('if (previous && previous !== newest) {')
  )
  check(
    'a batch is classified as touching a group / root, and every content root is rescanned (a swapped root gets stamped too)',
    stripped.includes('const { touched, added } = groupBatchEffect(records)') &&
      stripped.includes('for (const root of document.querySelectorAll(CONTENT_SLOT)) {') &&
      stripped.includes('restamp(root, added || !stamped.has(root))') &&
      /for \(const node of record\.removedNodes\) \{\s*stripStampsIn\(node\)/.test(stripped)
  )
  {
    const makeGroup = () => {
      const attrs = new Map()
      const calls = { set: 0 }
      return {
        nodeType: 1,
        attrs,
        calls,
        getAttribute: key => (key === 'data-slot' ? 'aui_message-group' : attrs.has(key) ? attrs.get(key) : null),
        setAttribute: (key, value) => {
          calls.set += 1
          attrs.set(key, value)
        },
        removeAttribute: key => attrs.delete(key),
        querySelector: () => null,
        querySelectorAll: () => []
      }
    }
    const makeRoot = groups => ({
      querySelectorAll: selector => (selector === "[data-slot='aui_message-group']" ? groups : [])
    })
    const g1 = makeGroup()
    const g2 = makeGroup()
    const root = makeRoot([g1, g2])

    const first = api.stampNewest(root, null, true)
    check(
      'stampNewest stamps only the last group, and a repeated call is a no-op (no re-add)',
      first === g2 &&
        g2.attrs.has('data-bubble-layout-newest') &&
        !g1.attrs.has('data-bubble-layout-newest') &&
        api.stampNewest(root, g2, true) === g2 &&
        g2.calls.set === 1
    )

    const g3 = makeGroup()
    const grown = makeRoot([g1, g2, g3])
    check(
      'a newer group moves the stamp: the old one loses it, the new one gains it',
      api.stampNewest(grown, g2, true) === g3 &&
        g3.attrs.has('data-bubble-layout-newest') &&
        !g2.attrs.has('data-bubble-layout-newest')
    )

    const shrunk = makeRoot([g1])
    check(
      'a removal-only batch (animate false) drops the stale stamp without animating the older row that becomes newest',
      api.stampNewest(shrunk, g3, false) === g1 &&
        !g3.attrs.has('data-bubble-layout-newest') &&
        !g1.attrs.has('data-bubble-layout-newest')
    )

    const g4 = makeGroup()
    g4.setAttribute('data-bubble-layout-newest', '')
    check(
      'an empty root returns null and strips the previous stamp',
      api.stampNewest(makeRoot([]), g4, true) === null && !g4.attrs.has('data-bubble-layout-newest')
    )

    const reattached = makeGroup()
    reattached.setAttribute('data-bubble-layout-newest', '')
    api.stripStampsIn(reattached)
    api.stampNewest(makeRoot([reattached]), reattached, true)
    check(
      'a node re-inserted without its stamp (same object, newest === previous) gets the attribute back',
      reattached.attrs.has('data-bubble-layout-newest')
    )

    const textNode = { nodeType: 3 }
    const textOnly = api.groupBatchEffect([{ addedNodes: [textNode], removedNodes: [] }])
    const addedBatch = api.groupBatchEffect([{ addedNodes: [g1], removedNodes: [] }])
    const removedBatch = api.groupBatchEffect([{ addedNodes: [], removedNodes: [g1] }])
    const hostRoot = {
      nodeType: 1,
      getAttribute: () => null,
      querySelector: selector => (selector === "[data-slot='aui_message-group']" ? g1 : null),
      querySelectorAll: () => []
    }
    const rootSwappedIn = api.groupBatchEffect([{ addedNodes: [hostRoot], removedNodes: [] }])
    check(
      'groupBatchEffect ignores text streaming, flags a group add/remove, and treats a whole content root carrying groups as an add',
      !textOnly.touched &&
        !textOnly.added &&
        addedBatch.touched &&
        addedBatch.added &&
        removedBatch.touched &&
        !removedBatch.added &&
        rootSwappedIn.touched &&
        rootSwappedIn.added
    )

    const stampedGroup = makeGroup()
    stampedGroup.setAttribute('data-bubble-layout-newest', '')
    const detached = { nodeType: 1, getAttribute: () => null, querySelectorAll: () => [stampedGroup] }
    api.stripStampsIn(detached)
    check('stripStampsIn clears the stamp from a removed subtree', !stampedGroup.attrs.has('data-bubble-layout-newest'))
  }
  check(
    'only the user bubble animates (core already slides each assistant message in)',
    !css.includes("aui_assistant-message-content')") &&
      !enterSelector.includes('aui_assistant-message-content')
  )
  check(
    'duration, easing and offset land in the rule and the keyframes',
    css.includes('animation: bubble-layout-enter 260ms cubic-bezier(0.16, 1, 0.3, 1);') &&
      css.includes('@keyframes bubble-layout-enter { from { opacity: 0; translate: 0 10px; } to { opacity: 1; translate: 0 0; } }')
  )
  check(
    'every easing option maps to its own CSS timing function',
    ['snap', 'ease-out', 'ease', 'linear'].every(option =>
      option === 'snap'
        ? api.buildCss({ ...defaults, enterEasing: 'snap' }).includes('cubic-bezier(0.16, 1, 0.3, 1)')
        : api.buildCss({ ...defaults, enterEasing: option }).includes(`260ms ${option};`)
    )
  )
  check(
    'a negative offset sinks from above',
    api.buildCss({ ...defaults, enterOffsetPx: -12 }).includes('translate: 0 -12px;')
  )
  check(
    'enterMs 0 injects no animation rule at all (stock snap)',
    (() => {
      const off = api.buildCss({ ...defaults, enterMs: 0 })
      return !off.includes('@keyframes') && !off.includes('animation:')
    })()
  )
  check(
    'enterMs clamps to 0..1000 and the offset to ±24',
    api.readPrefsFrom({ enterMs: 5000 }).enterMs === 1000 &&
      api.readPrefsFrom({ enterMs: -5 }).enterMs === 0 &&
      api.readPrefsFrom({ enterOffsetPx: 99 }).enterOffsetPx === 24 &&
      api.readPrefsFrom({ enterOffsetPx: -99 }).enterOffsetPx === -24
  )
  check('an unknown easing falls back to the default', api.readPrefsFrom({ enterEasing: 'bounce' }).enterEasing === 'snap')
  check('a cleared enterMs falls back to the default, not 0', api.readPrefsFrom({ enterMs: '', enterOffsetPx: '  ' }).enterMs === 260 && api.readPrefsFrom({ enterOffsetPx: null }).enterOffsetPx === 10)

  // Storage round-trip: savePrefs normalises, writes the store AND the atom.
  const saved = api.savePrefs({ bubbleColor: ' #112233 ', accentStrength: 30 })
  check(
    'savePrefs normalises and writes every field',
    saved.bubbleColor === '#112233' && saved.accentStrength === 30 && saved.overlayColor === '' && storeData.prefs.accentStrength === 30
  )
  check('savePrefs updates the atom the stylesheet reads', api.prefs().bubbleColor === '#112233' && api.prefs().accentStrength === 30)
  check(
    'savePrefs merges over the stored record (one field keeps the rest)',
    (() => {
      const next = api.savePrefs({ overlayColor: ' #ffffff ' })
      return next.bubbleColor === '#112233' && next.accentStrength === 30 && next.overlayColor === '#ffffff' && next.overlayStrength === 15
    })()
  )
  check('savePrefs keeps the stored colour when the patch omits it', api.savePrefs({}).overlayColor === '#ffffff')
  check('savePrefs clamps an out-of-range strength', api.savePrefs({ overlayStrength: 999 }).overlayStrength === 100)
  check(
    'an invalid saved colour resets only that field',
    (() => {
      const next = api.savePrefs({ bubbleColor: 'red; }' })
      return next.bubbleColor === '' && next.accentStrength === 30 && next.overlayColor === '#ffffff'
    })()
  )
  const reset = api.savePrefs(defaults)
  check('the reset path writes the defaults', JSON.stringify(reset) === JSON.stringify(defaults) && JSON.stringify(api.prefs()) === JSON.stringify(defaults))
}

// ── 2f. bubble-process · CSS scope, labels, prefs, turn latch ─────────────────
function bubbleProcessChecks() {
  console.log('\n[logic] bubble-process · CSS, labels, prefs, latch (shipped source)')

  const file = path.join(REPO, 'veneer', 'src', 'bubble-process.js')
  const source = fs.readFileSync(file, 'utf8')

  // 1) CSS contract: every hide rule is scoped to the live turn pair.
  const cssBlock = extract(source, ['const THREAD_SLOT =', 'const setActivityAtom'])
  if (!cssBlock) {
    fail('could not extract buildCss from bubble-process')
  } else {
    const api = new Function(
      `const LINE_ATTR = 'bubble-process-line'
${cssBlock}
return { buildCss }`
    )()
    const all = api.buildCss({ toolRows: true, coreRow: true, settleMs: 3000 })
    const summaryReadonly = '[data-slot="aui_turn-work-summary"] { pointer-events: none; cursor: default; }'
    check(
      'tool rows are hidden across the transcript column, never on other pages',
      all.includes('[data-slot="thread"] [data-slot="tool-block"] { display: none !important; }') &&
        !/^\[data-slot="tool-block"\]/m.test(all) &&
        !all.includes('bp-live')
    )
    check(
      'core activity and loading rows are hidden across the transcript',
      all.includes('[data-slot="thread"] [data-slot="aui_turn-activity"]') &&
        all.includes('[data-slot="thread"] [data-slot="aui_response-loading"]')
    )
    check(
      'reasoning rows are hidden across the transcript, whatever the prefs say',
      all.includes('[data-slot="thread"] [data-slot="aui_thinking-disclosure"]') &&
        all.includes('[data-slot="thread"] [data-slot="aui_thinking-snippet"]') &&
        !all.includes('[data-bp-live]')
    )
    check(
      'the settled work line keeps its time readout but loses the unfold handle',
      all.includes(summaryReadonly) &&
        all.includes(
          '[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"] > span:last-child { display: none !important; }'
        ) &&
        !all.includes('[data-slot="aui_turn-work-summary"] { display: none')
    )
    const none = api.buildCss({ toolRows: false, coreRow: false, settleMs: 3000 })
    check(
      'with both prefs off no hide rule for tool rows / core rows is emitted',
      !none.includes('tool-block') && !none.includes('aui_turn-activity')
    )
    check(
      'the reasoning hide and the read-only work line stay on with both prefs off',
      none.includes('[data-slot="thread"] [data-slot="aui_thinking-disclosure"]') && none.includes(summaryReadonly)
    )
    check(
      'line geometry defaults (12px gap, 16px min-height) are written into the CSS',
      all.includes('margin-top: 12px;') && all.includes('min-height: 16px;')
    )
    check(
      'line height and gap prefs reach the CSS',
      api.buildCss({ toolRows: true, coreRow: true, settleMs: 3000, lineHeightPx: 32, gapPx: 4 }).includes(
        'margin-top: 4px;'
      ) &&
        api.buildCss({ toolRows: true, coreRow: true, settleMs: 3000, lineHeightPx: 32, gapPx: 4 }).includes(
          'min-height: 32px;'
        )
    )
    check(
      'the two hides toggle independently',
      !api.buildCss({ toolRows: false, coreRow: true, settleMs: 3000 }).includes('tool-block') &&
        !api.buildCss({ toolRows: true, coreRow: false, settleMs: 3000 }).includes('aui_turn-activity')
    )
    check(
      'the line itself is always styled (scaffold tokens + Portal live-row look)',
      all.includes('[data-bubble-process-line]') &&
        all.includes('var(--conversation-tool-font-size') &&
        all.includes(':root[data-shell="portal"]') &&
        all.includes('[data-bp-glyph="spin"]') &&
        all.includes('--portal-text-quiet-opacity') &&
        all.includes('bubble-process-spin') &&
        all.includes('[data-bp-steptimer]')
    )
    check('the line carries the scaffold mark core fades on', source.includes("setAttribute('data-conversation-scaffold', '')"))
  }

  // 2) The label stays neutral: no tool name, command or preview may reach
  //    the line (the removed describeTool mapping must not come back).
  const helpers = extract(source, ['const isChinese = () =>', 'const $activity'])
  const plainSource = stripJsComments(source)
  if (!helpers) {
    fail('could not extract the locale helpers from bubble-process')
  } else {
    const make = lang =>
      new Function(
        `const document = { documentElement: { lang: '${lang}' } }
const navigator = { language: '${lang}' }
${helpers}
return { label, zh }`
      )()
    check('the idle label is the neutral 处理中', make('zh-CN').label() === '处理中')
    check('the English label is neutral too', make('en-US').label() === 'Working')
    check(
      'gateway states use generic wait labels, never tool detail',
      plainSource.includes("onLive('message.delta', () => setActivity(zh('生成回复', 'Writing the reply')))") &&
        plainSource.includes("setActivity(zh('整理上下文', 'Summarizing the thread'))") &&
        plainSource.includes("onWaiting('approval.request', zh('等待批准', 'Waiting for approval'))")
    )
    check(
      'reasoning deltas refresh only the latch — the handler prints no text',
      plainSource.includes("onLive('reasoning.delta')\n") && !plainSource.includes("onLive('reasoning.delta',")
    )
  }
  check(
    'no tool name / command / preview mapping survives in the module',
    !plainSource.includes('describeTool') &&
      !plainSource.includes('baseName') &&
      !plainSource.includes('clip(') &&
      !plainSource.includes('执行命令') &&
      !plainSource.includes('搜索代码') &&
      !plainSource.includes('思考中') &&
      !plainSource.includes('$progress') &&
      !plainSource.includes('setProgress') &&
      !plainSource.includes('data-bp-progress') &&
      !plainSource.includes('tool-summary-title') &&
      !plainSource.includes('clearLive') &&
      !plainSource.includes('markLive') &&
      !plainSource.includes('readPaneContent') &&
      !plainSource.includes('LIVE_ATTR') &&
      !plainSource.includes('state.label') &&
      !plainSource.includes('state.progress')
  )
  check(
    'tool.generating and tool.progress only refresh the latch — no handler prints text',
    plainSource.includes("onLive('tool.generating')\n") &&
      plainSource.includes("onLive('tool.progress')\n") &&
      !plainSource.includes("onLive('tool.generating',") &&
      !plainSource.includes("onLive('tool.progress',")
  )
  const toolStart = extract(plainSource, [
    "ctx.onEvent('tool.start', event => {",
    "ctx.onEvent('tool.complete', event => {"
  ])
  check(
    'a tool.start clears the neutral label instead of naming the tool',
    Boolean(toolStart) &&
      toolStart.includes("setActivity('')") &&
      !/setActivity\((?!'')/.test(toolStart) &&
      !/\$activity\.set\(/.test(toolStart) &&
      !/setActivity\([^)]*payload/.test(source)
  )

  // 3) Prefs coercion.
  const prefBlock = extract(source, ["const PREF_KEY = 'prefs'", 'const $prefs = atom(PREF_DEFAULTS)'])
  if (!prefBlock) {
    fail('could not extract prefs helpers from bubble-process')
  } else {
    const api = new Function(
      `${prefBlock}
const $prefs = { set: () => {} }
return { readPrefsFrom, savePrefs, PREF_DEFAULTS }`
    )()
    const defaults = api.PREF_DEFAULTS
    const junk = api.readPrefsFrom({ toolRows: 'yes', coreRow: 0, settleMs: 'abc' })
    check('an empty record reads as the defaults', JSON.stringify(api.readPrefsFrom({})) === JSON.stringify(defaults))
    check('a non-boolean toggle falls back to the default', junk.toolRows === defaults.toolRows && junk.coreRow === defaults.coreRow)
    check('a real boolean is kept', api.readPrefsFrom({ toolRows: false }).toolRows === false)
    check('an unparsable number falls back to the default', junk.settleMs === defaults.settleMs)
    check('a too-large delay clamps to the top', api.readPrefsFrom({ settleMs: 999999 }).settleMs === 20000)
    check('a negative delay clamps to the bottom', api.readPrefsFrom({ settleMs: -5 }).settleMs === 500)
    check(
      'line height / gap clamp to their bounds',
      api.readPrefsFrom({ lineHeightPx: 999, gapPx: -3 }).lineHeightPx === 64 &&
        api.readPrefsFrom({ lineHeightPx: 999, gapPx: -3 }).gapPx === 0
    )
    check('line height / gap default cleanly', api.readPrefsFrom({}).lineHeightPx === 16 && api.readPrefsFrom({}).gapPx === 12)
    check('savePrefs clamps on the way in', api.savePrefs({ settleMs: 1 }).settleMs === 500)
    check('junk input cannot throw', typeof api.savePrefs(null).settleMs === 'number')
    check(
      'cleared / null / false numbers fall back to the default, not the lower bound',
      api.readPrefsFrom({ settleMs: '', lineHeightPx: null, gapPx: false }).settleMs === defaults.settleMs &&
        api.readPrefsFrom({ settleMs: '', lineHeightPx: null, gapPx: false }).lineHeightPx === defaults.lineHeightPx &&
        api.readPrefsFrom({ settleMs: '', lineHeightPx: null, gapPx: false }).gapPx === defaults.gapPx
    )
    check('a numeric string still parses', api.readPrefsFrom({ settleMs: '1200' }).settleMs === 1200)
    check(
      'the settings page offers every knob',
      source.includes("checkbox('toolRows'") &&
        source.includes("checkbox('coreRow'") &&
        source.includes("'lineHeightPx',") &&
        source.includes("'gapPx',") &&
        source.includes("'settleMs',")
    )
  }

  // 4) Turn latch: holds while a tool is in flight, closes only after settleMs.
  const settleMs = Number(/settleMs: (\d+)/.exec(source)?.[1] || NaN)
  const latch = extract(source, [
    'const pendingBySession = Object.create(null)',
    '    const onLive = (type, handler) =>'
  ])
  if (!settleMs || !latch) {
    fail('could not extract the latch block from bubble-process')
  } else {
    const api = new Function(
      `let __busy = false, __awaiting = false, __focused = 's1', __bySession = {}, __turn = false
let __now = 0, __timers = [], __activity = '', __prefs = { settleMs: ${settleMs} }, __paints = 0
const prefs = () => __prefs
const Date = { now: () => __now }
const $activity = { get: () => __activity, set: value => { __activity = value } }
const $turn = { get: () => __turn, set: value => { __turn = value } }
const $step = { set: () => {}, get: () => 0 }
const $stepSince = { set: () => {} }
const stateAtom = get => ({ get, subscribe: () => () => {} })
const host = { state: {
  busy: stateAtom(() => __busy),
  awaitingResponse: stateAtom(() => __awaiting),
  busyBySession: stateAtom(() => __bySession),
  focusedSessionId: stateAtom(() => __focused)
} }
const scheduleTimeout = (fn, ms) => { __timers.push({ at: __now + ms, fn }) }
const resetLine = () => {}
const paint = () => { __paints += 1 }
let turnStartedAt = 0
${latch}
const tick = ms => {
  __now += ms
  for (;;) {
    const due = __timers.filter(t => t.at <= __now).sort((a, b) => a.at - b.at)[0]
    if (!due) break
    __timers.splice(__timers.indexOf(due), 1)
    due.fn()
  }
}
return { live, bumpPending, resetPending, focusedLive, pinUnscoped, tick, state: () => ({ turn: __turn, paints: __paints }), pending: () => pendingBySession, waiting: () => waitingBySession, setFocused: value => { __focused = value } }`
    )()

    api.bumpPending({ session_id: 's1' }, 1)
    api.live()
    check('a live event opens the turn and paints once', api.state().turn === true && api.state().paints === 1)
    api.tick(settleMs - 100)
    check('a tool in flight holds the turn open past the close window', api.state().turn === true)
    api.bumpPending({ session_id: 's1' }, -1)
    api.tick(100)
    check('with the tool done the turn closes after settleMs', api.state().turn === false)
    api.live()
    api.tick(settleMs - 1)
    check('the turn stays open just under settleMs', api.state().turn === true)
    api.tick(1)
    check('the turn closes at settleMs of silence', api.state().turn === false)

    // Unscoped stream events (no session_id) belong to the focused turn: their
    // in-flight count must land on a key focusedLive actually reads.
    api.bumpPending({ type: 'tool.start' }, 1)
    check('an unscoped tool.start counts for the focused session', api.pending().s1 === 1, JSON.stringify(api.pending()))
    check('…and focusedLive sees it', api.focusedLive() === true)
    api.bumpPending({ type: 'tool.complete' }, -1)
    check('an unscoped completion clears the focused session', !api.pending().s1, JSON.stringify(api.pending()))

    // Unscoped start/complete stay on ONE key across a chat switch (pinned at
    // message.start), so switching chats mid-turn cannot strand a count at 1.
    api.setFocused('s1')
    api.pinUnscoped({ type: 'message.start' })
    api.bumpPending({ type: 'tool.start' }, 1)
    api.setFocused('s2')
    api.bumpPending({ type: 'tool.complete' }, -1)
    check(
      'an unscoped start/complete pair stays on the pinned chat across a focus switch',
      !api.pending().s1 && !api.pending().s2,
      JSON.stringify(api.pending())
    )
    api.setFocused('s1')

    // close() ends only the focused chat's bookkeeping.
    api.bumpPending({ session_id: 's1' }, 1)
    api.bumpPending({ session_id: 's2' }, 1)
    api.live()
    api.bumpPending({ session_id: 's1' }, -1)
    api.tick(settleMs * 2)
    check(
      'closing the focused turn keeps another session’s count',
      api.state().turn === false && !api.pending().s1 && api.pending().s2 === 1,
      JSON.stringify(api.pending())
    )
    api.resetPending()

    // No focused chat means no bookkeeping of ours to end — never wipe all.
    api.bumpPending({ session_id: 's1' }, 1)
    api.bumpPending({ session_id: 's2' }, 1)
    api.live()
    api.setFocused(null)
    api.tick(settleMs * 2)
    check(
      'closing with no focused session leaves every chat’s count alone',
      api.state().turn === false && api.pending().s1 === 1 && api.pending().s2 === 1,
      JSON.stringify(api.pending())
    )
    api.setFocused('s1')
    api.resetPending()
  }

  check('the approval prompt event is a wait state', source.includes("onWaiting('approval.request'"))
  const cancelAt = source.indexOf("ctx.onEvent('request.cancel'")
  const cancelBody = cancelAt < 0 ? '' : source.slice(cancelAt, source.indexOf('for (const type of [', cancelAt))
  check('a canceled wait clears the wait flag in its own handler', cancelBody.includes('clearWaiting(event)'))
  const settledAt = source.indexOf('for (const type of [')
  const settledBody =
    settledAt < 0 ? '' : source.slice(settledAt, source.indexOf("ctx.onEvent('message.complete'", settledAt))
  check(
    'a settled / expired wait clears the flag and its stale label',
    settledBody.includes('clearWaiting(event)') && settledBody.includes("setActivity('')")
  )
  const completeAt = source.indexOf("ctx.onEvent('message.complete'")
  const completeBody = completeAt < 0 ? '' : source.slice(completeAt, source.indexOf('const unsubscribe = [', completeAt))
  check('message.complete reconciles the in-flight count for its chat', completeBody.includes('resetPending(session)'))
  const closeAt = source.indexOf('const close = () => {')
  const closeBody = closeAt < 0 ? '' : source.slice(closeAt, source.indexOf('const live = () => {', closeAt))
  const closeCode = closeBody.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  check(
    'close() clears only the focused chat and never sweeps all when none is focused',
    closeCode.includes('if (focused) resetPending(focused)') && !/resetPending\(\)/.test(closeCode)
  )

  // Settled fold: a stored open fold is closed once; a real activation on the
  // read-only time line is swallowed, a programmatic click still closes it.
  const foldBlock = extract(source, ['const collapseOpenWorkFolds = () =>', 'const paint = () => {'])
  if (!foldBlock) {
    fail('could not extract the settled-work fold guard from bubble-process')
  } else {
    let query = []
    const document = { querySelectorAll: () => query }
    const api = new Function('document', `${foldBlock}\nreturn { collapseOpenWorkFolds, blockWorkFoldToggle }`)(document)

    let clicks = 0
    const attrs = {}
    const openToggle = {
      hasAttribute: name => name in attrs,
      setAttribute: (name, value) => {
        attrs[name] = value
      },
      click: () => {
        clicks += 1
      }
    }
    query = [openToggle]
    api.collapseOpenWorkFolds()
    api.collapseOpenWorkFolds()
    check('an open settled fold is clicked shut once', clicks === 1 && attrs['data-bp-fold-closed'] === '')

    const ev = (isTrusted, onToggle) => {
      const event = {
        isTrusted,
        prevented: false,
        stopped: false,
        preventDefault() {
          this.prevented = true
        },
        stopPropagation() {
          this.stopped = true
        },
        target: { closest: selector => (onToggle && selector.includes('disclosure-row-toggle') ? {} : null) }
      }

      api.blockWorkFoldToggle(event)

      return event
    }
    const trusted = ev(true, true)
    check('a real activation on the settled fold is swallowed', trusted.prevented && trusted.stopped)
    const untrusted = ev(false, true)
    check('a programmatic click still closes the fold', !untrusted.prevented && !untrusted.stopped)
    const elsewhere = ev(true, false)
    check('clicks elsewhere are untouched', !elsewhere.prevented && !elsewhere.stopped)
  }

  // 5) A message sent mid-turn mounts a fresh pair holding only its user
  //    bubble while the running message is still pending (core keeps that
  //    section unfolded). The status line must stay anchored to the running
  //    turn, never jump under the just-sent prompt.
  const pairBlock = extract(source, ['const contentHasVisible = ', 'const ensureLine = '])
  if (!pairBlock) {
    fail('could not extract the live-pair helpers from bubble-process')
  } else {
    const mkPair = ({ content = false, streaming = false, activity = '', loading = false, progress = false }) => {
      const state = { content, streaming, activity, loading, progress }
      const contentNode = { children: [], getClientRects: () => [{}] }
      const marks = {
        '[data-message-streaming="true"]': () => (state.streaming ? {} : null),
        '[data-slot="aui_response-loading"]': () => (state.loading ? {} : null),
        '[data-slot="tool-progress"]': () => (state.progress ? {} : null),
        '[data-slot="aui_turn-activity"]': () => (state.activity ? { className: state.activity } : null)
      }
      const set = key => value => {
        state[key] = value
      }

      return {
        setContent: set('content'),
        setStreaming: set('streaming'),
        setActivity: set('activity'),
        setLoading: set('loading'),
        setProgress: set('progress'),
        querySelectorAll: sel => (sel.includes('aui_assistant-message-content') && state.content ? [contentNode] : []),
        querySelector: sel => {
          if (sel.includes('aui_assistant-message-content')) {
            return state.content ? contentNode : null
          }

          // A comma-separated selector (pairIsBusy's mark query) matches on
          // the first listed part that is set.
          for (const part of sel.split(',')) {
            const make = marks[part.trim()]
            const node = make ? make() : null

            if (node) {
              return node
            }
          }

          return null
        }
      }
    }
    const thread = {
      pairs: [],
      querySelectorAll(sel) {
        return sel === '[data-slot="aui_turn-pair"]' ? this.pairs : []
      }
    }
    const api = new Function(
      'document',
      `let line = null
${pairBlock}
return { resolveLive }`
    )({})

    const running = mkPair({ content: true, streaming: true })
    thread.pairs = [running]
    check('a running turn resolves to its own turn pair', api.resolveLive(thread).pair === running)

    const midRun = mkPair({ content: false, streaming: false })
    thread.pairs = [running, midRun]
    const holding = api.resolveLive(thread)
    check(
      'a prompt-only pair mounted mid-turn never takes the line off the running turn',
      holding.pair === running && holding.anchor !== midRun
    )

    // Between model outputs the running pair is not streaming: a tool executes
    // or an approval waits. It is still the running turn and must keep the line.
    running.setStreaming(false)
    running.setActivity('meta')
    const busyHold = api.resolveLive(thread)
    check(
      'a busy non-streaming running pair still keeps the line when a prompt lands mid-turn',
      busyHold.pair === running && busyHold.anchor !== midRun
    )

    // An sr-only activity row is core's screen-reader mirror, not a live mark.
    running.setActivity('sr-only')
    check('an sr-only activity row does not keep a pair busy', api.resolveLive(thread).pair === midRun)

    // Loading row and tool-progress each mark a busy pair on their own, with no
    // assistant content on it and a prompt-only pair mounted after it.
    for (const [mark, set] of [
      ['loading', 'setLoading'],
      ['tool-progress', 'setProgress']
    ]) {
      const busy = mkPair({ content: true })
      busy[set](true)
      thread.pairs = [busy, mkPair({})]
      check(
        `a ${mark} row alone keeps the running pair when a prompt lands mid-turn`,
        api.resolveLive(thread).pair === busy
      )
      busy[set](false)
      check(`without the ${mark} row the pair reads as settled`, api.resolveLive(thread).pair === thread.pairs[1])
    }

    // The scan reaches past a second prompt-only pair, not just one pair back.
    const twoBack = mkPair({ content: true, activity: 'meta' })
    thread.pairs = [twoBack, mkPair({}), mkPair({})]
    check('a busy pair two pairs back still keeps the line', api.resolveLive(thread).pair === twoBack)

    const settledOld = mkPair({ content: true })
    thread.pairs = [settledOld, midRun]
    check('once the old turn settles the newest pair is the turn again', api.resolveLive(thread).pair === midRun)

    midRun.setContent(true)
    midRun.setStreaming(true)
    check('a reply mounting in the newest pair keeps it as the live pair', api.resolveLive(thread).pair === midRun)

    check(
      'the per-pair live marker is gone: the hides live in CSS for the whole transcript',
      !plainSource.includes('bp-live') && plainSource.includes('const pair = livePairIn(target)')
    )
  }
}

// ── 2g. sidebar-toolkit · outline rule + project chat fold (shipped source) ──
function sidebarToolkitChecks() {
  console.log('\n[logic] sidebar-toolkit · outline rule + project chat fold (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'src', 'sidebar-toolkit.js'), 'utf8')
  const strippedSidebar = stripJsComments(source)
  const atomStub = initial => {
    let value = initial

    return { get: () => value, set: next => { value = next }, subscribe: () => () => {} }
  }
  const block = extract(source, ['const ID =', 'export default'])

  if (!block) {
    fail('could not extract the stylesheet constants from the source')

    return
  }

  const api = new Function(
    'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Input', 'host', 'usePluginI18n', 'useValue',
    `${block}\nreturn { ID, STYLE_ID, CSS }`
  )(
    atomStub, v => [v, () => {}], () => null, () => null, () => null, () => null,
    { notify() {} }, () => key => key, v => v
  )
  const css = api.CSS

  check('plugin id matches the folder', api.ID === 'sidebar-toolkit')
  check('style element id is stable', api.STYLE_ID === 'sidebar-toolkit-css')
  check(
    'rule is scoped to the portal sidebar agent heading',
    /^\.portal-sidebar \[data-slot='agent-heading'\]/.test(css.trim())
  )
  check(
    'core SVG outline is hidden unconditionally',
    /\.portal-sidebar \[data-slot='agent-heading'\] \.portal-agent-outline \{\s*display: none;\s*\}/.test(css)
  )
  check(
    'brand outline only when a card disclosure reports expanded',
    css.includes(
      ".portal-sidebar [data-slot='agent-heading'][data-outline-visible]:has(.portal-agent-collapse[aria-expanded='true'])"
    )
  )
  check(
    'brand outline uses the core token at the outline rect settled 60% opacity',
    css.includes('outline-color: color-mix(in srgb, var(--portal-text-brand) 60%, transparent);')
  )
  check(
    'no collapsed-state selector and no !important (the SVG is hidden always)',
    !css.includes("aria-expanded='false'") && !css.includes('!important')
  )
  check(
    'fold CSS hides marked project chat rows (item and branch cluster)',
    /\.portal-project-chats \.portal-session-item\[data-stk-hidden='true'\],\s*\.portal-project-chats \.portal-session-cluster\[data-stk-hidden='true'\] \{\s*display: none;\s*\}/.test(css)
  )
  check(
    'project row override restores roll-up / count / chevron after a mouse click',
    /\.portal-sidebar\s+\.portal-project-item:focus-within:not\(:hover\):not\(:has\(:focus-visible\)\):not\(:has\(\[data-state='open'\]\)\)\s+\.portal-collapsed-rollup,/.test(
      css
    ) &&
      /\.portal-project-item:focus-within:not\(:hover\):not\(:has\(:focus-visible\)\):not\(:has\(\[data-state='open'\]\)\)\s+\.portal-project-count,/.test(
        css
      ) &&
      /\.portal-project-item:focus-within:not\(:hover\):not\(:has\(:focus-visible\)\):not\(:has\(\[data-state='open'\]\)\)\s+\.portal-project-chevron \{\s*opacity: 1;\s*\}/.test(
        css
      )
  )
  check(
    'project row override hides the row actions under the same mouse-focus case',
    /\.portal-project-item:focus-within:not\(:hover\):not\(:has\(:focus-visible\)\):not\(:has\(\[data-state='open'\]\)\)\s+\.portal-project-actions \{\s*opacity: 0;\s*\}/.test(
      css
    )
  )
  check(
    'project row override is scoped to fine-pointer hover devices (touch keeps core)',
    css.includes('@media (hover: hover) and (pointer: fine)')
  )
  check('the style element is reused by id, not duplicated', source.includes('getElementById(STYLE_ID)'))
  check('the created style element carries the stable id', source.includes('style.id = STYLE_ID'))
  check('register writes the shipped stylesheet', source.includes('style.textContent = CSS'))
  check('dispose removes the style element', /style\.remove\(\)/.test(source))

  // Prefs coercion: hand-edited storage must not poison the sweep.
  const prefsBlock = extract(source, ['const PREF_KEY =', 'function readPrefs()'])
  const prefsApi = prefsBlock
    ? new Function(`${prefsBlock}\nreturn { PREF_DEFAULTS, clampLimit, normalizeEasing, readPrefsFrom }`)()
    : null

  check('prefs block extracted', Boolean(prefsApi))
  if (prefsApi) {
    check(
      'defaults are 5 completed chats, the agent arc on, the project animation on, core curves and no time window',
      prefsApi.PREF_DEFAULTS.limit === 5 &&
        prefsApi.PREF_DEFAULTS.agentArc === true &&
        prefsApi.PREF_DEFAULTS.projectAnim === true &&
        prefsApi.PREF_DEFAULTS.agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)' &&
        prefsApi.PREF_DEFAULTS.agentCollapseEase === 'ease-in' &&
        !('hours' in prefsApi.PREF_DEFAULTS)
    )
    check(
      'limit clamps to 1..50 and falls back on garbage',
      prefsApi.clampLimit(0) === 1 &&
        prefsApi.clampLimit(999) === 50 &&
        prefsApi.clampLimit('7') === 7 &&
        prefsApi.clampLimit('abc') === 5 &&
        prefsApi.clampLimit('') === 5
    )
    check(
      'an hours-era record keeps its limit, drops hours and defaults the arc, animation and curves',
      JSON.stringify(prefsApi.readPrefsFrom({ hours: 24, limit: 7 })) ===
        '{"limit":7,"agentArc":true,"projectAnim":true,"agentExpandEase":"cubic-bezier(0.45, 0, 0.55, 1)","agentCollapseEase":"ease-in"}'
    )
    check(
      'agentArc coercion: saved false stays false, a non-boolean falls back to the default',
      prefsApi.readPrefsFrom({ agentArc: false }).agentArc === false &&
        prefsApi.readPrefsFrom({ agentArc: 'no' }).agentArc === true &&
        prefsApi.readPrefsFrom({}).agentArc === true
    )
    check(
      'projectAnim coercion: saved false stays false, a non-boolean falls back to the default',
      prefsApi.readPrefsFrom({ projectAnim: false }).projectAnim === false &&
        prefsApi.readPrefsFrom({ projectAnim: 'no' }).projectAnim === true &&
        prefsApi.readPrefsFrom({}).projectAnim === true
    )
    check(
      'agent curve coercion: keywords survive, a bezier is canonicalised, out-of-range x / garbage / non-string fall back',
      prefsApi.readPrefsFrom({ agentExpandEase: ' ease-out ', agentCollapseEase: 'linear' }).agentExpandEase === 'ease-out' &&
        prefsApi.readPrefsFrom({ agentCollapseEase: 'linear' }).agentCollapseEase === 'linear' &&
        prefsApi.readPrefsFrom({ agentExpandEase: 'cubic-bezier(.45,0,.55,1)' }).agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)' &&
        prefsApi.readPrefsFrom({ agentExpandEase: 'cubic-bezier(1.2, 0, 0.5, 1)' }).agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)' &&
        prefsApi.readPrefsFrom({ agentExpandEase: 'cubic-bezier(0.2, 0, -0.5, 1)' }).agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)' &&
        prefsApi.readPrefsFrom({ agentExpandEase: 'spring(1, 2, 3)' }).agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)' &&
        prefsApi.readPrefsFrom({ agentCollapseEase: 42 }).agentCollapseEase === 'ease-in' &&
        prefsApi.readPrefsFrom({}).agentExpandEase === 'cubic-bezier(0.45, 0, 0.55, 1)'
    )
    check(
      'a bezier y value outside 0-1 is kept (overshoot is a real curve) while an x outside 0-1 falls back to the default',
      prefsApi.normalizeEasing('cubic-bezier(0.3, -0.2, 0.7, 1.4)', 'fallback') === 'cubic-bezier(0.3, -0.2, 0.7, 1.4)' &&
        prefsApi.normalizeEasing('cubic-bezier(-0.1, 0, 0.5, 1)', 'fallback') === 'fallback'
    )
    check(
      'canonical output re-reads to itself (fixed notation: exponent form would be rejected on the next read)',
      (() => {
        const tiny = prefsApi.normalizeEasing('cubic-bezier(0.0000001, 0, 0.5, 1)', 'fallback')
        const huge = prefsApi.normalizeEasing('cubic-bezier(0.3, 1000000, 0.7, 1)', 'fallback')
        const neg = prefsApi.normalizeEasing('cubic-bezier(0.5, -0.00000000001, 0.5, 1)', 'fallback')
        const shorthand = prefsApi.normalizeEasing('cubic-bezier(.5,0,.5,1)', 'fallback')

        return (
          tiny === 'cubic-bezier(0.0000001, 0, 0.5, 1)' &&
          prefsApi.normalizeEasing(tiny, 'fallback') === tiny &&
          huge === 'cubic-bezier(0.3, 1000000, 0.7, 1)' &&
          prefsApi.normalizeEasing(huge, 'fallback') === huge &&
          prefsApi.normalizeEasing('cubic-bezier(0.3, 1000000000000000000000, 0.7, 1)', 'fallback') === 'fallback' &&
          neg === 'cubic-bezier(0.5, 0, 0.5, 1)' &&
          prefsApi.normalizeEasing(neg, 'fallback') === neg &&
          shorthand === 'cubic-bezier(0.5, 0, 0.5, 1)' &&
          prefsApi.normalizeEasing(shorthand, 'fallback') === shorthand
        )
      })()
    )
    check(
      'an over-long or adversarial string is rejected fast (length cap before the regex)',
      (() => {
        // unterminated digit run and a comma flood: both quadratic shapes for an
        // ambiguous atom, so only the length cap keeps these fast
        const shapes = [`cubic-bezier(${'1'.repeat(200000)}`, `cubic-bezier(${'1,'.repeat(100000)}`]

        return shapes.every(shape => {
          const started = performance.now()
          const out = prefsApi.normalizeEasing(shape, 'fallback')

          return out === 'fallback' && performance.now() - started < 50
        })
      })()
    )
  }

  // Fold plan: the pure rule the sweep applies to each project's rows.
  const foldBlock = extract(source, ['const LIVE_STATES =', 'function unitRow'])
  const foldApi = foldBlock ? new Function(`${foldBlock}\nreturn { planProjectRows }`)() : null

  check('fold plan block extracted', Boolean(foldApi))
  if (foldApi) {
    const row = extra => ({ live: false, provisional: false, selected: false, ...extra })
    const plan = (units, limit = 5) => foldApi.planProjectRows(units, limit)

    {
      const out = plan(Array.from({ length: 8 }, () => row()))

      check(
        'first 5 rows stay, the rest fold',
        out.hidden.join(',') === 'false,false,false,false,false,true,true,true' && out.hiddenCount === 3,
        JSON.stringify(out)
      )
    }
    {
      const before = plan(Array.from({ length: 6 }, () => row()))
      const after = plan([row({ selected: true }), ...Array.from({ length: 5 }, () => row())])

      check(
        'selecting a chat inside the limit keeps the hidden set identical',
        before.hidden.join(',') === after.hidden.join(',') && before.hiddenCount === after.hiddenCount,
        `${JSON.stringify(before)} vs ${JSON.stringify(after)}`
      )
    }
    {
      const out = plan([row({ live: true }), ...Array.from({ length: 5 }, () => row())])

      check(
        'active rows past the limit stay visible on top of it (selected, live, draft)',
        plan([...Array.from({ length: 6 }, () => row()), row({ selected: true })]).hidden[6] === false &&
          plan([...Array.from({ length: 6 }, () => row()), row({ live: true })]).hidden[6] === false &&
          plan([...Array.from({ length: 6 }, () => row()), row({ provisional: true })]).hidden[6] === false &&
          out.hidden.join(',') === 'false,false,false,false,false,true' &&
          out.hiddenCount === 1
      )
    }
    {
      const out = plan(Array.from({ length: 4 }, () => row()), 2)

      check(
        'limit is configurable by position',
        out.hidden.join(',') === 'false,false,true,true' && out.hiddenCount === 2
      )
    }
    check(
      'the plan takes only (units, limit): no clock, no hours',
      foldApi.planProjectRows.length === 2 && !/HOUR_MS|hours/.test(foldBlock)
    )
  }

  // Live-turn latch: the pure event → latch logic the sweep's live hold rests on.
  const latchBlock = extract(source, ['const LIVE_ATTR =', 'function readUnit('])
  const buildLatchApi = focused =>
    new Function(
      'host',
      `${latchBlock}\nreturn { IDLE_CLOSE_MS, BUSY_SPARE_MS, TURN_ACTIVITY_EVENTS, CLOSE_EVENT_TYPES, storedIdFromKey, eventStoredId, eventRuntimeId, applyTurnEvent, expireIdleTurns, nextIdleDeadline, storedTurnLive, turnLatch }`
    )({ state: { focusedSessionId: { get: () => focused } } })
  const latchApi = latchBlock ? buildLatchApi('rt-focused') : null

  check('live-turn latch block extracted', Boolean(latchApi))
  if (latchApi) {
    const key = id => JSON.stringify(['', 'default', id])
    const fresh = () => ({ live: new Map(), storedByRuntime: new Map(), spared: new Map() })

    check(
      'row key parser reads the stored id out of data-session-key',
      latchApi.storedIdFromKey(key('stored-1')) === 'stored-1' &&
        latchApi.storedIdFromKey('') === '' &&
        latchApi.storedIdFromKey('not json') === ''
    )
    {
      const latch = fresh()
      const start = { type: 'message.start', session_id: 'rt-1' }

      check(
        'message.start opens the latch once',
        latchApi.applyTurnEvent(start, latch) === true &&
          latch.live.has('rt-1') &&
          latchApi.applyTurnEvent(start, latch) === false
      )
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'session.info', session_id: 'rt-2', payload: { running: true, stored_session_id: 'stored-2' } }, latch)

      check('session.info maps runtime to stored id and running:true opens', latch.live.has('rt-2') && latch.storedByRuntime.get('rt-2') === 'stored-2')

      const hold = { focusedStored: '', focusedBusy: false, busyByRuntime: null }

      check('a latched runtime reads live under its stored id', latchApi.storedTurnLive('stored-2', latch, hold) === true)

      latchApi.applyTurnEvent({ type: 'session.info', session_id: 'rt-2', payload: { running: false, stored_session_id: 'stored-2' } }, latch)

      check(
        'session.info running:false does NOT close the latch (the mid-turn false report is the case it covers)',
        latch.live.has('rt-2') && latchApi.storedTurnLive('stored-2', latch, hold) === true
      )

      latchApi.applyTurnEvent({ type: 'message.complete', session_id: 'rt-2' }, latch)

      check('message.complete closes the latch', !latch.live.has('rt-2') && latchApi.storedTurnLive('stored-2', latch, hold) === false)
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'tool.start', session_id: 'rt-3' }, latch)
      latchApi.applyTurnEvent({ type: 'gateway.ready' }, latch)

      check('gateway.ready closes every open latch', latch.live.size === 0)
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'message.start', session_id: 'rt-5', replayed: true }, latch)

      check(
        'a replayed activity frame never opens a latch (catch-up history is not a live turn)',
        latch.live.size === 0
      )

      latchApi.applyTurnEvent({ type: 'session.info', session_id: 'rt-5', payload: { running: true }, replayed: true }, latch)

      check('a replayed session.info running:true does not open either', !latch.live.has('rt-5'))

      latchApi.applyTurnEvent({ type: 'tool.start', session_id: 'rt-6' }, latch, 5000)

      const closedReplay = latchApi.applyTurnEvent({ type: 'message.complete', session_id: 'rt-6', replayed: true }, latch)

      check(
        'a replayed close still closes (a close missed while offline lands on replay)',
        closedReplay === true && !latch.live.has('rt-6')
      )
    }
    {
      const latch = fresh()
      const start = 1000

      latchApi.applyTurnEvent({ type: 'tool.start', session_id: 'rt-7' }, latch, start)

      check('a live frame records its activity time', latch.live.get('rt-7') === start)

      const coreIdle = { focusedStored: '', focusedBusy: false, busyByRuntime: { 'rt-7': false } }

      check(
        'an idle latch stays open inside IDLE_CLOSE_MS',
        latchApi.expireIdleTurns(latch, coreIdle, start + latchApi.IDLE_CLOSE_MS - 1) === false &&
          latch.live.has('rt-7')
      )

      const sparedAt = start + latchApi.IDLE_CLOSE_MS + 1
      const coreBusy = { focusedStored: '', focusedBusy: false, busyByRuntime: { 'rt-7': true } }

      check(
        'an idle latch core still reports busy is spared and its window restarts',
        latchApi.expireIdleTurns(latch, coreBusy, sparedAt) === false &&
          latch.live.has('rt-7') &&
          latch.live.get('rt-7') === sparedAt
      )

      check(
        'an idle latch core does not report busy closes after IDLE_CLOSE_MS',
        latchApi.expireIdleTurns(latch, coreIdle, sparedAt + latchApi.IDLE_CLOSE_MS + 1) === true &&
          !latch.live.has('rt-7')
      )
      check(
        'the nearest idle deadline is the earliest latched timestamp + IDLE_CLOSE_MS',
        latchApi.nextIdleDeadline({ live: new Map([['a', 4000], ['b', 1000]]) }) === 1000 + latchApi.IDLE_CLOSE_MS &&
          latchApi.nextIdleDeadline({ live: new Map() }) === 0
      )
    }
    {
      const latch = fresh()

      latch.storedByRuntime.set('rt-4', 'stored-4')
      latch.live.set('rt-4', 1)

      const busy = { focusedStored: '', focusedBusy: false, busyByRuntime: { 'rt-4': true } }

      check(
        'core busy by session paints only while the latch holds that runtime (never from core busy alone)',
        latchApi.storedTurnLive('stored-4', latch, busy) === true && (latch.live.clear(), latchApi.storedTurnLive('stored-4', latch, busy) === false)
      )
      check(
        'core focused busy keeps the focused stored id live',
        latchApi.storedTurnLive('stored-4', latch, { focusedStored: 'stored-4', focusedBusy: true, busyByRuntime: null }) === true &&
          latchApi.storedTurnLive('stored-4', latch, { focusedStored: 'stored-4', focusedBusy: false, busyByRuntime: null }) === false
      )
    }
    {
      // Switching away from a RUNNING chat: core moves focusedStoredSessionId
      // first and the runtime id only once the resume resolves, so one sweep
      // sees the NEW chat as focused while focusedBusy still describes the OLD,
      // running one. The old focused-pair heuristic wrote
      // storedByRuntime[oldRuntime] = newChat and painted the idle row live
      // until the old turn ended.
      const latch = fresh()

      latch.live.set('A', 1)

      const running = { focusedStored: 'A', focusedRuntime: 'A', focusedBusy: true, busyByRuntime: { A: true, B: false } }

      check('a running chat shows live on its own row', latchApi.storedTurnLive('A', latch, running) === true)

      const gap = { focusedStored: 'B', focusedRuntime: 'A', focusedBusy: true, busyByRuntime: { A: true, B: false } }

      check(
        'the focus-switch gap does not light the newly selected idle chat',
        latchApi.storedTurnLive('B', latch, gap) === false && latchApi.storedTurnLive('A', latch, gap) === true
      )

      const settled = { focusedStored: 'B', focusedRuntime: 'B', focusedBusy: false, busyByRuntime: { A: true, B: false } }

      check(
        'after the resume settles the idle chat stays dark while the old turn runs',
        latchApi.storedTurnLive('B', latch, settled) === false && latchApi.storedTurnLive('A', latch, settled) === true
      )

      // The runtime id must not be mapped onto the stored id by the focused
      // atom pair alone: the mapping comes only from an event's stored_session_id.
      const pairState = { focused: 'A', stored: 'B', busy: true, busyByRuntime: { A: true, B: false } }
      const pairApi = new Function(
        'host',
        `${latchBlock}\nreturn { coreTurnSnapshot, storedTurnLive, turnLatch }`
      )({
        state: {
          focusedSessionId: { get: () => pairState.focused },
          focusedStoredSessionId: { get: () => pairState.stored },
          busy: { get: () => pairState.busy },
          busyBySession: { get: () => pairState.busyByRuntime }
        }
      })

      pairApi.turnLatch.live.set('A', 1)

      const snapshot = pairApi.coreTurnSnapshot()

      check(
        'coreTurnSnapshot carries the focused runtime and the mismatched pair never writes storedByRuntime',
        snapshot.focusedRuntime === 'A' &&
          snapshot.focusedStored === 'B' &&
          pairApi.turnLatch.storedByRuntime.size === 0 &&
          pairApi.storedTurnLive('B', pairApi.turnLatch, snapshot) === false &&
          pairApi.storedTurnLive('A', pairApi.turnLatch, snapshot) === true
      )

      pairApi.turnLatch.storedByRuntime.set('rt-9', 'stored-9')
      pairApi.turnLatch.live.set('rt-9', 1)

      check(
        'an event-mapped runtime still lights its own stored row',
        pairApi.storedTurnLive('stored-9', pairApi.turnLatch, {
          focusedStored: 'stored-9',
          focusedRuntime: 'rt-9',
          focusedBusy: true,
          busyByRuntime: { 'rt-9': true }
        }) === true
      )
    }
    check(
      'activity events omit message.complete / session.reclaimed / gateway.ready (they are close signals)',
      !latchApi.TURN_ACTIVITY_EVENTS.includes('message.complete') &&
        !latchApi.TURN_ACTIVITY_EVENTS.includes('session.reclaimed') &&
        !latchApi.TURN_ACTIVITY_EVENTS.includes('gateway.ready')
    )
    check(
      'frames that ride on or outlive a turn never open the latch (session.usage, status.update, tool.complete)',
      !latchApi.TURN_ACTIVITY_EVENTS.includes('session.usage') &&
        !latchApi.TURN_ACTIVITY_EVENTS.includes('status.update') &&
        !latchApi.TURN_ACTIVITY_EVENTS.includes('tool.complete')
    )
    {
      const latch = fresh()
      let opened = false

      for (const event of [
        { type: 'status.update', session_id: 'rt-8', payload: { kind: 'goal', text: 'Goal achieved' } },
        { type: 'status.update', session_id: 'rt-8', payload: { kind: 'loop', text: 'loop tick' } },
        { type: 'status.update', session_id: 'rt-8', payload: { kind: 'process', text: 'job done' } },
        { type: 'session.usage', session_id: 'rt-8', payload: { prompt_cache_warm_until: 0 } },
        { type: 'tool.complete', session_id: 'rt-8' }
      ]) {
        opened = latchApi.applyTurnEvent(event, latch) || opened
      }

      check('post-turn / idle frames leave an unlatched runtime closed', opened === false && latch.live.size === 0)
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'message.start', session_id: 'rt-9' }, latch, 10)
      latchApi.applyTurnEvent({ type: 'message.complete', session_id: 'rt-9' }, latch, 20)

      const afterGoal = latchApi.applyTurnEvent(
        { type: 'status.update', session_id: 'rt-9', payload: { kind: 'goal', text: 'Goal not met' } },
        latch,
        30
      )
      const afterUsage = latchApi.applyTurnEvent({ type: 'session.usage', session_id: 'rt-9', payload: {} }, latch, 40)

      check(
        'a finished turn stays finished across a post-turn goal verdict and a usage keep-alive',
        !latch.live.has('rt-9') && afterGoal === false && afterUsage === false
      )
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'message.start', session_id: 'rt-10' }, latch)

      const changed = latchApi.applyTurnEvent(
        { type: 'session.reclaimed', session_id: '', payload: { session_id: 'rt-10', stored_session_id: 'rt-10', reason: 'idle_timeout' } },
        latch
      )

      check(
        'the reclaimed broadcast (empty top-level session_id, id nested in the payload) closes the latch',
        changed === true && !latch.live.has('rt-10')
      )
    }
    {
      const unscopedApi = buildLatchApi('rt-focus')
      const latch = fresh()

      unscopedApi.applyTurnEvent({ type: 'message.start' }, latch)

      const opened = latch.live.has('rt-focus')
      const closed = unscopedApi.applyTurnEvent({ type: 'message.complete' }, latch) === true && !latch.live.has('rt-focus')

      check('an unscoped stream frame falls back to the focused runtime (open and close)', opened && closed)

      const noneApi = buildLatchApi('')
      const none = fresh()

      noneApi.applyTurnEvent({ type: 'message.start' }, none)
      noneApi.applyTurnEvent({ type: 'message.complete' }, none)

      check('an unscoped frame with no focused runtime is dropped, not thrown on', none.live.size === 0)
    }
    {
      const latch = fresh()

      latchApi.applyTurnEvent({ type: 'approval.request', session_id: 'rt-11' }, latch)
      const settled = latchApi.applyTurnEvent({ type: 'approval.settled', session_id: 'rt-11' }, latch)

      latchApi.applyTurnEvent({ type: 'clarify.request', session_id: 'rt-12' }, latch)
      const cancelled = latchApi.applyTurnEvent({ type: 'request.cancel', session_id: 'rt-12' }, latch)

      latchApi.applyTurnEvent({ type: 'message.start', session_id: 'rt-13' }, latch)
      const errored = latchApi.applyTurnEvent({ type: 'error', session_id: 'rt-13', payload: { message: 'boom' } }, latch)

      check(
        'a settled wait, a cancelled request and an error frame close the latch',
        settled === true && cancelled === true && errored === true && latch.live.size === 0
      )
    }
    {
      const latch = fresh()
      const start = 1_000_000
      const busy = { focusedStored: '', focusedBusy: false, busyByRuntime: { 'rt-14': true } }

      latchApi.applyTurnEvent({ type: 'tool.start', session_id: 'rt-14' }, latch, start)

      let t = start
      let closedAt = 0

      for (let i = 0; i < 8; i += 1) {
        t += latchApi.IDLE_CLOSE_MS + 1

        if (latchApi.expireIdleTurns(latch, busy, t) === true && !closedAt) {
          closedAt = i + 1
        }
      }

      check(
        'the busy spare is bounded by BUSY_SPARE_MS, then the latch closes even while core reports busy',
        latchApi.BUSY_SPARE_MS === 3 * latchApi.IDLE_CLOSE_MS &&
          closedAt === 4 &&
          !latch.live.has('rt-14') &&
          !latch.spared.has('rt-14')
      )
    }
  }
  check(
    'the latch reads the row attribute core actually stamps (data-working="true") and subscribes the close frames',
    source.includes(`unit.querySelector('[data-working="true"]')`) &&
      source.includes('group.querySelector(`[${LIVE_ATTR}="true"], [data-working="true"]`)') &&
      source.includes('...CLOSE_EVENT_TYPES')
  )
  check(
    'live mark CSS hides the idle dot and paints a spinning arc + label only on data-stk-live rows',
    css.includes(".portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status']::after") &&
      css.includes('@keyframes stk-live-spin') &&
      css.includes(".portal-session-item[data-stk-live='true'] .portal-type-slot::after") &&
      css.includes('content: attr(data-stk-live-label);') &&
      css.includes(".portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status'] > * {")
  )
  check(
    'the paint only targets rows core is not already reporting live on',
    /const want = !coreLive && Boolean\(id && storedTurnLive\(id, turnLatch, core\)\)/.test(source)
  )
  check(
    'register subscribes gateway events and the core busy/focus atoms',
    source.includes('ctx.onEvent(type, event =>') &&
      source.includes('host.state.busyBySession') &&
      source.includes('host.state.focusedStoredSessionId')
  )

  // Running-agent arc: the agent card overlays core's travelling ring while any
  // chat under the agent runs; the expanded brand outline stays underneath.
  check(
    'agent arc CSS reuses core .arc-border in the brand colour over the card',
    css.includes(".portal-sidebar [data-slot='agent-heading'] > .arc-border.arc-row.stk-agent-arc {") &&
      css.includes('--arc-c1: var(--portal-text-brand);') &&
      css.includes('--arc-c2: color-mix(in srgb, var(--portal-text-brand) 45%, transparent);') &&
      css.includes('--arc-radius: var(--portal-sidebar-agent-radius);') &&
      css.includes('z-index: 2;')
  )
  check(
    'expanded brand outline rule is kept (the arc is an overlay, option 2)',
    css.includes('outline-color: color-mix(in srgb, var(--portal-text-brand) 60%, transparent);')
  )
  check(
    'the sweep runs the agent arc pass after the live marks',
    /sweepLiveMarks\(sidebar\)\s*\n\s*sweepAgentArcs\(sidebar, prefs\)\s*\n\s*retargetClipAnimations\(sidebar, prefs\)/.test(strippedSidebar)
  )
  check(
    'dispose removes every arc node',
    /for \(const el of document\.querySelectorAll\(`\[\$\{AGENT_ARC_ATTR\}\]`\)\) \{\s*\n\s*el\.remove\(\)/.test(source)
  )
  check(
    'the arc node counts as plugin-owned (never an app mutation) in the observer filter',
    source.includes('node.matches(OUR_NODE_SELECTOR)') &&
      /const OUR_NODE_SELECTOR = `\$\{MORE_SELECTOR\}, \[\$\{AGENT_ARC_ATTR\}\]`/.test(source)
  )
  check(
    'agentArc reaches the consumer and the settings page (checkbox)',
    source.includes('Boolean(prefs.agentArc)') &&
      source.includes('jsx(Checkbox, {') &&
      source.includes("checked: Boolean(draft.agentArc)") &&
      source.includes("t('settings.agentArcLabel')")
  )

  const arcBlock = extract(source, ['const LIVE_STATES =', 'function projectKey('])
  const createdArcs = []
  const arcDoc = {
    createElement: () => {
      const node = {
        className: '',
        attrs: {},
        parent: null,
        removed: false,
        setAttribute(key, value) {
          node.attrs[key] = String(value)
        },
        getAttribute(key) {
          return key in node.attrs ? node.attrs[key] : null
        },
        hasAttribute(key) {
          return key in node.attrs
        },
        remove() {
          node.removed = true

          if (node.parent) {
            node.parent.children = node.parent.children.filter(child => child !== node)
          }
        }
      }
      createdArcs.push(node)

      return node
    }
  }
  const arcApi = arcBlock
    ? new Function('document', `${arcBlock}\nreturn { sweepAgentArcs, agentHasLiveChat, AGENT_ARC_ATTR }`)(arcDoc)
    : null

  check('agent arc block extracted', Boolean(arcApi))
  if (arcApi) {
    const makeGroup = ({ working = false, tagged = false, states = [] } = {}) => ({
      querySelector(sel) {
        if (sel.includes('data-working') && working) {
          return {}
        }

        if (sel.includes('data-stk-live') && tagged) {
          return {}
        }

        return null
      },
      querySelectorAll(sel) {
        return sel.includes('session-status')
          ? states.map(state => ({ getAttribute: key => (key === 'data-state' ? state : null) }))
          : []
      }
    })
    const makeHeading = group => {
      const heading = {
        children: [],
        closest: sel => (sel === '[data-slot="agent-group"]' ? group : null),
        appendChild(node) {
          node.parent = heading
          heading.children.push(node)

          return node
        }
      }

      return heading
    }
    const makeSidebar = headings => ({ querySelectorAll: sel => (sel === '[data-slot="agent-heading"]' ? headings : []) })
    const arcCount = heading => heading.children.filter(child => child.hasAttribute(arcApi.AGENT_ARC_ATTR)).length

    {
      const group = makeGroup({ working: true })
      const heading = makeHeading(group)
      const sidebar = makeSidebar([heading])

      arcApi.sweepAgentArcs(sidebar, { agentArc: true })

      const node = heading.children[0]

      check(
        'a collapsed running agent (core data-working) gets exactly one core arc node',
        heading.children.length === 1 &&
          node.className === 'arc-border arc-row stk-agent-arc' &&
          node.getAttribute('aria-hidden') === 'true' &&
          node.attrs !== undefined
      )

      arcApi.sweepAgentArcs(sidebar, { agentArc: true })

      check(
        'a repeated sweep reuses the node (difference write, the animation never restarts)',
        heading.children.length === 1 && createdArcs.length === 1 && heading.children[0] === node
      )

      group.querySelector = sel => (sel.includes('data-working') ? null : null)

      arcApi.sweepAgentArcs(sidebar, { agentArc: true })

      check(
        'when the agent stops running the arc node is removed',
        heading.children.length === 0 && node.removed === true
      )
    }
    {
      const idle = makeGroup({ states: ['idle', 'unread'] })

      check(
        'idle and unread marks do not light the arc',
        arcApi.agentHasLiveChat(idle) === false &&
          arcApi.agentHasLiveChat(makeGroup({ states: ['working'] })) === true &&
          arcApi.agentHasLiveChat(makeGroup({ tagged: true })) === true &&
          arcApi.agentHasLiveChat(makeGroup({ working: true })) === true
      )
    }
    {
      const group = makeGroup({ states: ['delegating'] })
      const heading = makeHeading(group)
      const sidebar = makeSidebar([heading])

      arcApi.sweepAgentArcs(sidebar, { agentArc: false })

      check('the agentArc pref off paints nothing', heading.children.length === 0)

      arcApi.sweepAgentArcs(sidebar, { agentArc: true })
      arcApi.sweepAgentArcs(sidebar, { agentArc: false })

      check(
        'turning the pref off removes a live arc',
        heading.children.length === 0 && arcCount(heading) === 0
      )
    }
  }

  // Project expand / collapse animation: a first-seen chats node tweens open,
  // an open project row's click tweens closed and is replayed to core.
  const motionBlock = extract(source, ['const PROJECT_MOTION_MS =', 'function unitRow('])
  const motionApi = motionBlock
    ? new Function(
        `${motionBlock}\nreturn { PROJECT_MOTION_MS, PROJECT_MOTION_EASE, projectMotionFrames, startProjectMotion, projectCollapseTarget, projectExpandAnimates, projectMotions, knownProjectChats, projectOpenStates }`
      )()
    : null

  check('project motion block extracted', Boolean(motionApi))
  if (motionApi) {
    const makeChats = () => {
      const calls = []
      const chats = {
        style: { overflow: '' },
        animate(frames, options) {
          const listeners = {}
          const animation = {
            frames,
            options,
            addEventListener(type, fn) {
              listeners[type] = fn
            },
            fire(type) {
              if (typeof listeners[type] === 'function') {
                listeners[type]()
              }
            },
            cancel() {
              if (typeof listeners.cancel === 'function') {
                listeners.cancel()
              }
            }
          }

          calls.push(animation)

          return animation
        }
      }

      return { chats, calls }
    }

    {
      const { chats, calls } = makeChats()
      const animation = motionApi.startProjectMotion(chats, 0, 120)

      check(
        'expand tween grows height and opacity from 0 to the list height linear, clipping while it runs',
        calls.length === 1 &&
          calls[0].frames[0].height === '0px' &&
          calls[0].frames[0].opacity === 0 &&
          calls[0].frames[1].height === '120px' &&
          calls[0].frames[1].opacity === 1 &&
          calls[0].options.duration === motionApi.PROJECT_MOTION_MS &&
          calls[0].options.easing === 'linear' &&
          motionApi.PROJECT_MOTION_EASE === 'linear' &&
          chats.style.overflow === 'hidden'
      )
      animation.fire('finish')

      check(
        'finish releases the clip and stops tracking the motion',
        chats.style.overflow === '' && motionApi.projectMotions.size === 0
      )
    }
    {
      const { chats, calls } = makeChats()
      const animation = motionApi.startProjectMotion(chats, 80, 0)

      check(
        'collapse tween shrinks height to 0 and fades out',
        calls[0].frames[0].height === '80px' &&
          calls[0].frames[0].opacity === 1 &&
          calls[0].frames[1].height === '0px' &&
          calls[0].frames[1].opacity === 0
      )
      animation.fire('cancel')

      check(
        'cancel also releases the clip and stops tracking',
        chats.style.overflow === '' && motionApi.projectMotions.size === 0
      )
    }
    check(
      'a chats node without WAAPI is left to core instant show',
      motionApi.startProjectMotion({ style: {}, animate: null }, 0, 10) === null
    )
    {
      const key = 'agent\u0000proj'

      motionApi.projectOpenStates.clear()
      motionApi.projectOpenStates.set(key, true)

      check(
        'a chats remount while its project already reported open (Agent expand) is not tweened',
        motionApi.projectExpandAnimates(key, { projectAnim: true }) === false
      )

      motionApi.projectOpenStates.set(key, false)

      check(
        'a project that last reported closed tweens on its own expand only when the pref is on',
        motionApi.projectExpandAnimates(key, { projectAnim: true }) === true &&
          motionApi.projectExpandAnimates(key, { projectAnim: false }) === false &&
          motionApi.projectExpandAnimates('', { projectAnim: true }) === false &&
          motionApi.projectExpandAnimates('agent\u0000other', { projectAnim: true }) === false
      )
    }
    check(
      'the sweep records each project row open state AFTER deciding on first-seen chats',
      source.indexOf('projectOpenStates.set(key,') > source.indexOf('projectExpandAnimates(projectKey(chats), prefs)') &&
        source.indexOf('projectExpandAnimates(projectKey(chats), prefs)') > 0
    )
    {
      const { chats, calls } = makeChats()
      const first = motionApi.startProjectMotion(chats, 0, 120)
      motionApi.startProjectMotion(chats, 60, 0)

      check(
        'a second tween on the same list cancels the first instead of stacking two',
        chats.style.overflow === 'hidden' &&
          motionApi.projectMotions.size === 1 &&
          calls.length === 2 &&
          calls[0].frames[0].height === '0px'
      )
      first.fire('finish')

      check(
        'the cancelled tween finishing late cannot release the clip of the live one',
        chats.style.overflow === 'hidden' && motionApi.projectMotions.size === 1
      )
      calls[1].fire('finish')

      check(
        'the live tween finishing releases the clip and stops tracking',
        chats.style.overflow === '' && motionApi.projectMotions.size === 0
      )
    }
    {
      const chatsNode = { nodeType: 1 }
      const makeEvent = ({ expanded = 'true', inSidebar = true, hasChats = true } = {}) => {
        const group = { querySelector: sel => (hasChats && sel === '.portal-project-chats' ? chatsNode : null) }
        const row = {
          getAttribute: key => (key === 'aria-expanded' ? expanded : null),
          closest: sel => {
            if (sel === '.portal-sidebar') {
              return inSidebar ? {} : null
            }

            if (sel === '[data-slot="portal-project-group"]') {
              return inSidebar ? group : null
            }

            return null
          }
        }

        return { target: { closest: sel => (sel === '.portal-project-row' ? row : null) } }
      }
      const open = motionApi.projectCollapseTarget(makeEvent())

      check(
        'an open project row click resolves to that row and its chats',
        Boolean(open) && open.chats === chatsNode
      )
      check(
        'a collapsed row, a row outside the sidebar and a project without chats are not intercepted',
        motionApi.projectCollapseTarget(makeEvent({ expanded: 'false' })) === null &&
          motionApi.projectCollapseTarget(makeEvent({ inSidebar: false })) === null &&
          motionApi.projectCollapseTarget(makeEvent({ hasChats: false })) === null
      )
    }
  }
  check(
    'the sweep tweens a first-seen project chats node and skips ones already on screen',
    source.includes('knownProjectChats.has(chats)') &&
      source.includes('startProjectMotion(chats, 0, height)') &&
      source.indexOf("for (const chats of document.querySelectorAll('.portal-project-chats'))") >
        source.indexOf('register(ctx) {')
  )
  check(
    'the collapse click is intercepted at document capture and replayed to core behind a suppress guard',
    source.includes("listen(document, 'click', onProjectClickCapture, true)") &&
      source.includes('suppressProjectClick = true') &&
      source.includes('row.click()')
  )
  check(
    'projectAnim reaches the consumer and the settings page (checkbox)',
    source.includes('prefs.projectAnim') &&
      source.includes('checked: Boolean(draft.projectAnim)') &&
      source.includes("t('settings.projectAnimLabel')")
  )
  check(
    'agent curves reach the consumer, the settings inputs and the sidebar-click microtask',
    /effect\.setKeyframes\(next\)\s*\}\s*applyClipEasing\(effect, frames, prefs\)/.test(strippedSidebar) &&
      strippedSidebar.includes('effect.updateTiming({ easing })') &&
      strippedSidebar.includes("textField('agentExpandEase', t('settings.agentExpandEaseLabel'), t('settings.agentExpandEaseHint'))") &&
      strippedSidebar.includes("textField('agentCollapseEase', t('settings.agentCollapseEaseLabel'), t('settings.agentCollapseEaseHint'))") &&
      /const onClick = event => \{[\s\S]*?origin\.closest\('\.portal-sidebar'\)[\s\S]*?syncClipDisclosures\(\)/.test(strippedSidebar) &&
      strippedSidebar.includes('queueMicrotask(sync)')
  )
  check(
    'dispose cancels in-flight project tweens and clears the collapse map',
    source.includes('for (const entry of [...projectMotions])') &&
      source.includes('collapsingProjects = new WeakMap()')
  )

  // Sweep scheduler: the first mutation must sweep before paint, later ones coalesce.
  const sweeperBlock = extract(source, ['function createSweeper(', '/** Open projects'])
  const sweeperApi = sweeperBlock ? new Function(`${sweeperBlock}\nreturn createSweeper`)() : null

  check('sweeper block extracted', Boolean(sweeperApi))
  if (sweeperApi) {
    let now = 1_000
    const runs = []
    const timers = []
    const sweeper = sweeperApi(
      () => runs.push(now),
      () => now,
      (fn, ms) => {
        const timer = { at: now + ms, fn, cancelled: false }
        timers.push(timer)

        return () => {
          timer.cancelled = true
        }
      },
      150
    )

    sweeper.schedule()
    check('the first schedule sweeps synchronously (before any paint)', runs.join(',') === '1000')

    now = 1_010
    sweeper.schedule()
    sweeper.schedule()
    check(
      'mutations inside the window coalesce into one trailing sweep',
      runs.join(',') === '1000' && timers.length === 1 && timers[0].at === 1_150
    )

    now = timers[0].at
    timers[0].fn()
    check('the trailing sweep runs at the window edge', runs.join(',') === '1000,1150')

    now = 1_160
    sweeper.schedule()
    sweeper.cancel()
    check('cancel drops the pending trailing sweep', timers[1].cancelled === true && runs.join(',') === '1000,1150')

    now = 1_400
    sweeper.schedule()
    check('after the window a new mutation sweeps immediately again', runs.join(',') === '1000,1150,1400')

    sweeper.schedule()
    now = 1_510
    sweeper.schedule()
    const pending = timers[timers.length - 1]
    sweeper.flush()
    check(
      'flush (a childList batch) sweeps at once and cancels the pending trailing sweep',
      pending.cancelled === true && runs.join(',') === '1000,1150,1400,1510'
    )
  }

  // Clip tween retarget: the fold shrinks the Agent body after core measured it.
  const retargetBlock = extract(source, ['const CLIP_SELECTOR =', '// ── project expand / collapse animation'])
  const retargetApi = retargetBlock
    ? new Function(
        `${retargetBlock}\nreturn { retargetHeightFrames, clipAnimationDirection, applyClipEasing, retargetClipAnimations }`
      )()
    : null

  check('clip retarget block extracted', Boolean(retargetApi))
  if (retargetApi) {
    const retargetHeightFrames = retargetApi.retargetHeightFrames
    const expand = retargetHeightFrames([{ height: '0px' }, { height: '2000px' }], 400)

    check(
      'an upward tween is retargeted to the folded height',
      Array.isArray(expand) &&
        expand.length === 2 &&
        expand[0].height === '0px' &&
        expand[1].height === '400px'
    )
    check(
      'a collapse tween (last frame 0px) is left alone',
      retargetHeightFrames(
        [
          { height: '800px', offset: 0 },
          { height: '800px', offset: 0.16 },
          { height: '0px', offset: 1 }
        ],
        800
      ) === null
    )
    check(
      'an already-matching target is left alone',
      retargetHeightFrames([{ height: '0px' }, { height: '400px' }], 400) === null &&
        retargetHeightFrames([{ opacity: '0' }, { opacity: '1' }], 400) === null
    )
    check(
      'clip direction comes from the last height frame: positive = expand, 0px = collapse, anything else unknown',
      retargetApi.clipAnimationDirection([{ height: '0px' }, { height: '120px' }]) === 'expand' &&
        retargetApi.clipAnimationDirection([
          { height: '800px', offset: 0 },
          { height: '800px', offset: 0.16 },
          { height: '0px', offset: 1 }
        ]) === 'collapse' &&
        retargetApi.clipAnimationDirection([{ opacity: '0' }, { opacity: '1' }]) === '' &&
        retargetApi.clipAnimationDirection([]) === ''
    )
    {
      const calls = []
      const effect = { updateTiming: timing => calls.push(timing) }
      const prefs = { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' }

      retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '120px' }], prefs)
      retargetApi.applyClipEasing(effect, [{ height: '120px' }, { height: '0px' }], prefs)

      check(
        'the running clip tween gets the curve for its direction through updateTiming',
        calls.length === 2 && calls[0].easing === 'linear' && calls[1].easing === 'ease-in'
      )
    }
    {
      const timing = []
      let frames = [{ height: '0px' }, { height: '900px' }]
      const effect = {
        getKeyframes: () => frames,
        setKeyframes: next => {
          frames = next
        },
        updateTiming: next => timing.push(next)
      }
      const animation = { playState: 'running', effect }
      const clip = { scrollHeight: 300, getAnimations: () => [animation] }
      const sidebar = { querySelectorAll: sel => (sel.includes('portal-agent-body-clip') ? [clip] : []) }
      const prefs = { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' }

      retargetApi.retargetClipAnimations(sidebar, prefs)

      check(
        'the sweep pass retargets the folded height and sets the expand curve on the same tween',
        frames[1].height === '300px' && timing.length === 1 && timing[0].easing === 'linear'
      )
      animation.playState = 'finished'
      frames = [{ height: '0px' }, { height: '900px' }]
      timing.length = 0

      retargetApi.retargetClipAnimations(sidebar, prefs)

      check(
        'a settled animation (not running) is never touched',
        frames[1].height === '900px' && timing.length === 0
      )
    }
    {
      const timing = []
      const effect = {
        getKeyframes: () => [{ height: '0px' }, { height: '120px' }],
        setKeyframes: () => {},
        updateTiming: next => timing.push(next)
      }

      retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '120px' }], { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' })
      effect.getTiming = () => ({ easing: 'linear' })
      retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '120px' }], { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' })
      effect.getTiming = () => ({ easing: 'ease-in' })
      retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '120px' }], { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' })
      check(
        'updateTiming is called once when the running curve differs, and skipped when getTiming reports the requested curve already',
        timing.length === 2 &&
          timing[0].easing === 'linear' &&
          timing[1].easing === 'linear'
      )
    }
    check(
      'a row tween (no height frame), a missing pref and an effect without updateTiming are left alone',
      (() => {
        const calls = []
        const effect = { updateTiming: timing => calls.push(timing) }
        const prefs = { agentExpandEase: 'linear', agentCollapseEase: 'ease-in' }

        retargetApi.applyClipEasing(effect, [{ opacity: '0' }, { opacity: '1' }], prefs)
        retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '10px' }], null)
        retargetApi.applyClipEasing(effect, [{ height: '0px' }, { height: '10px' }], { agentExpandEase: '' })

        try {
          retargetApi.applyClipEasing({}, [{ height: '0px' }, { height: '10px' }], prefs)
        } catch {
          return false
        }

        return calls.length === 0
      })()
    )
  }
  check(
    'the sweep no longer reads timestamps or ticks on a timer',
    !/session-meta|time\[datetime\]|HOUR_MS|setInterval/.test(source) &&
      !/HOURS_(MIN|MAX)|clampHours|hoursLabel|hoursHint|prefs\.hours/.test(source)
  )

  // Register contract (document-less host: tests / webapp): the settings page,
  // the plugin i18n bundle and the prefs read all land before the DOM guard.
  const stripped = source.replace(/^import[^\n]*\n/gm, '').replace('export default {', 'const plugin = {')
  const calls = { disposed: 0, i18n: 0, settings: null }
  const storageData = {}

  const plugin = new Function(
    'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Input', 'host', 'usePluginI18n', 'useValue', 'document',
    `${stripped}\nreturn plugin`
  )(
    atomStub, v => [v, () => {}], () => null, () => null, () => null, () => null,
    { notify() {} }, () => key => key, v => v, undefined
  )

  plugin.register({
    storage: {
      get: (key, fallback) => (key in storageData ? storageData[key] : fallback),
      set: (key, value) => { storageData[key] = value }
    },
    i18n: {
      register: () => {
        calls.i18n += 1

        return () => {}
      }
    },
    registerSettingsPage: page => {
      calls.settings = page

      return () => {}
    },
    onDispose: () => {
      calls.disposed += 1
    }
  })

  check('register keeps the plugin id', plugin.id === 'sidebar-toolkit')
  check('module register leaves i18n bundle registration to the veneer shell', calls.i18n === 0 && !source.includes('ctx.i18n.register('))
  check(
    'register no longer registers a page; the module exports its knobs block for the Veneer page',
    calls.settings === null && typeof plugin.settings === 'function'
  )
  check('document-less host returns before touching the DOM', calls.disposed === 0)
  check(
    'fold row prints Show more with the folded count and Show less when open',
    /more:\s*n => `显示更多 \(\$\{n\}\)`/.test(source) && source.includes("less: '收起'")
  )

  // Observer filter: a record outside the sidebar must not walk its removed
  // subtree — a chat switch detaches the whole transcript in one commit.
  const touchesBlock = extract(source, ['function touchesSidebar(', 'function isForeignRecord('])
  const touchesSidebar = touchesBlock ? new Function(`${touchesBlock}\nreturn touchesSidebar`)() : null

  check('sidebar observer filter block extracted', typeof touchesSidebar === 'function')
  if (touchesSidebar) {
    const outside = { nodeType: 1, closest: () => null, matches: () => false, querySelector: () => null }
    const removedTrap = {
      nodeType: 1,
      closest: () => null,
      matches: () => false,
      querySelector: () => {
        throw new Error('removed subtree was walked')
      }
    }
    let walkedRemoved = false

    try {
      walkedRemoved = touchesSidebar({ target: outside, addedNodes: [], removedNodes: [removedTrap] }) === true
    } catch {
      walkedRemoved = true
    }

    check('removed transcript nodes are never walked by querySelector', !walkedRemoved)
    check(
      'a sidebar mount (added node containing .portal-sidebar) still schedules a sweep',
      touchesSidebar({
        target: outside,
        addedNodes: [{ nodeType: 1, matches: sel => sel === '.portal-sidebar', querySelector: () => null }],
        removedNodes: []
      }) === true
    )
    check(
      'a record whose target sits inside the sidebar is still accepted',
      touchesSidebar({
        target: { nodeType: 1, closest: sel => (sel === '.portal-sidebar' ? {} : null) },
        addedNodes: [],
        removedNodes: []
      }) === true
    )
  }
}

// ── 2h. chat-switch-fade · chat-switch CSS contract (shipped source) ────────
function chatSwitchFadeChecks() {
  console.log('\n[logic] chat-switch-fade · switch fade stylesheet (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'src', 'chat-switch-fade.js'), 'utf8')
  const block = extract(source, ['const ID =', 'export default'])

  if (!block) {
    fail('could not extract the stylesheet constants from the source')

    return
  }

  const atomStub = initial => {
    let value = initial
    const listeners = new Set()

    return {
      get: () => value,
      set: next => {
        value = next
        listeners.forEach(fn => fn())
      },
      subscribe: fn => {
        listeners.add(fn)
        fn()

        return () => listeners.delete(fn)
      }
    }
  }
  // Multi-line import statements (the SDK import block spans lines) — strip each
  // whole statement, not just its first line.
  const stripped = source
    .replace(/^import[\s\S]*?from\s+'[^']+'\r?\n/gm, '')
    .replace('export default {', 'const plugin = {')
  const created = []
  const documentStub = {
    head: { appendChild: el => created.push(el) },
    getElementById: id => created.find(el => el.id === id) || null,
    createElement: () => ({ id: '', textContent: '', removed: false, remove() { this.removed = true } })
  }
  const disposeStubs = {
    atom: atomStub,
    useState: v => [v, () => {}],
    jsx: () => null,
    jsxs: () => null,
    Button: () => null,
    Input: () => null,
    Select: () => null,
    SelectContent: () => null,
    SelectItem: () => null,
    SelectTrigger: () => null,
    SelectValue: () => null,
    host: { notify() {} },
    usePluginI18n: () => key => key,
    useValue: v => v
  }
  const makeInstance = (doc, win = { location: { hash: '#/session/abc', pathname: '/' } }) =>
    new Function(
      'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Input', 'Select', 'SelectContent', 'SelectItem',
      'SelectTrigger', 'SelectValue', 'host', 'usePluginI18n', 'useValue', 'document', 'window',
      `${stripped}\nreturn { plugin, ID, STYLE_ID, VIEWPORT, SWITCHING, SKIPPED, MESSAGES, PREF_DEFAULTS, EASINGS, PREF_KEY, buildCss, readPrefsFrom, clampDuration, clampOffset, normalizeEasing, savePrefs, onNewChatRoute, syncSkipStamp }`
    )(
      disposeStubs.atom, disposeStubs.useState, disposeStubs.jsx, disposeStubs.jsxs, disposeStubs.Button,
      disposeStubs.Input, disposeStubs.Select, disposeStubs.SelectContent, disposeStubs.SelectItem,
      disposeStubs.SelectTrigger, disposeStubs.SelectValue, disposeStubs.host, disposeStubs.usePluginI18n,
      disposeStubs.useValue, doc, win
    )
  const api = makeInstance(documentStub)
  const css = api.buildCss(api.PREF_DEFAULTS)

  check('plugin id matches the folder', api.ID === 'chat-switch-fade')
  check('style element id is stable', api.STYLE_ID === 'chat-switch-fade-css')
  check(
    'selectors target the transcript viewport inside a chat surface, on the switching marker',
    api.VIEWPORT.includes('[data-chat-surface]') &&
      api.VIEWPORT.includes("[data-slot='aui_thread-viewport']") &&
      api.SWITCHING.includes('[data-chat-surface][data-session-switching]')
  )
  check('new-chat draft stamp keeps the hold rule off that surface', api.SWITCHING.includes(':not([data-csf-skip])'))
  check(
    'marker changes are watched on the session-switching attribute only',
    source.includes("attributeFilter: ['data-session-switching']") && source.includes("record.attributeName !== 'data-session-switching'")
  )
  check(
    'draft stamp rule also lifts the core portal mask from the stamped draft',
    css.includes(`${api.SKIPPED} {\n  visibility: visible;\n}`) && api.SKIPPED.includes('[data-csf-skip]') && !css.includes('!important')
  )
  check(
    'a marker armed on a non-draft route is re-checked per frame until core releases it',
    source.includes('requestAnimationFrame(tick)') &&
      source.includes("querySelectorAll('[data-chat-surface][data-session-switching]')") &&
      /cancelAnimationFrame\(frame\)/.test(source)
  )
  check(
    'dispose disconnects the marker observer and drops the draft stamp',
    /observer\?\.disconnect\(\)/.test(source) && source.includes('el.removeAttribute(SKIP_ATTR)')
  )

  // Draft route detection: HashRouter keeps the route in location.hash and
  // writes it before React commits the `/` route.
  const routeBlock = extract(source, ['function onNewChatRoute(', 'function syncSkipStamp('])
  const newChatRoute = routeBlock
    ? new Function(`let window = { location: {} }\n${routeBlock}\nreturn location => { window.location = location; return onNewChatRoute() }`)()
    : null

  check('draft route helper extracted', typeof newChatRoute === 'function')
  if (newChatRoute) {
    const at = location => newChatRoute(location)
    check(
      'new-chat route (hash #/ or bare /) is recognised',
      at({ hash: '#/', pathname: '/' }) === true && at({ hash: '', pathname: '/' }) === true && at({ hash: '#', pathname: '/' }) === true
    )
    check(
      'a session route is not mistaken for a draft',
      at({ hash: '#/session/abc', pathname: '/' }) === false &&
        at({ hash: '#/session/abc?profile=default', pathname: '/' }) === false &&
        at({ hash: '', pathname: '/session/abc' }) === false &&
        at({ hash: '#/settings', pathname: '/' }) === false
    )
  }

  // Skip-stamp behaviour across a route change: a marker armed on a session
  // route gets stamped as soon as the route turns draft, and is dropped again
  // once the marker goes (or the route leaves the draft).
  const surfaceStub = () => {
    const attrs = new Set()

    return {
      nodeType: 1,
      hasAttribute: name => attrs.has(name),
      setAttribute: name => attrs.add(name),
      removeAttribute: name => attrs.delete(name)
    }
  }
  const stampWin = { location: { hash: '#/session/abc', pathname: '/' } }
  const stampApi = makeInstance(documentStub, stampWin)
  const stampSurface = surfaceStub()

  stampSurface.setAttribute('data-session-switching')
  stampApi.syncSkipStamp(stampSurface)
  const stampedOnSessionRoute = stampSurface.hasAttribute('data-csf-skip')
  stampWin.location = { hash: '#/', pathname: '/' }
  stampApi.syncSkipStamp(stampSurface)
  const stampedAfterRouteChange = stampSurface.hasAttribute('data-csf-skip')
  stampSurface.removeAttribute('data-session-switching')
  stampApi.syncSkipStamp(stampSurface)

  check(
    'a marker armed on a session route is stamped once the route turns draft, and unstamped on release',
    stampedOnSessionRoute === false &&
      stampedAfterRouteChange === true &&
      stampSurface.hasAttribute('data-csf-skip') === false
  )

  // Route-watch loop: pushState fires no event, so the per-frame tick must
  // catch the route change and stop by itself when core releases the marker.
  {
    const surfaces = []
    const loopDoc = {
      head: { appendChild: () => {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', remove() {} }),
      documentElement: {},
      querySelectorAll: sel => {
        if (sel === '[data-chat-surface]') {
          return surfaces
        }

        if (sel === '[data-chat-surface][data-session-switching]') {
          return surfaces.filter(s => s.hasAttribute('data-session-switching'))
        }

        if (sel === '[data-csf-skip]') {
          return surfaces.filter(s => s.hasAttribute('data-csf-skip'))
        }

        return []
      }
    }
    const loopWin = { location: { hash: '#/session/abc', pathname: '/' } }
    const frames = []
    const savedRaf = globalThis.requestAnimationFrame
    const savedCancel = globalThis.cancelAnimationFrame
    const savedObserver = globalThis.MutationObserver
    let observerCallback = null
    let cancelled = 0

    globalThis.requestAnimationFrame = fn => {
      frames.push(fn)

      return frames.length
    }
    globalThis.cancelAnimationFrame = () => {
      cancelled += 1
    }
    globalThis.MutationObserver = class {
      constructor(callback) {
        observerCallback = callback
      }
      observe() {}
      disconnect() {}
    }

    try {
      const loopApi = makeInstance(loopDoc, loopWin)
      const loopDisposers = []

      loopApi.plugin.register({
        storage: { get: (key, fallback) => fallback, set() {} },
        i18n: { register: () => () => {} },
        onDispose: fn => loopDisposers.push(fn)
      })

      const loopSurface = surfaceStub()

      surfaces.push(loopSurface)
      loopSurface.setAttribute('data-session-switching')
      observerCallback([{ attributeName: 'data-session-switching', target: loopSurface }])
      const beforeTick = loopSurface.hasAttribute('data-csf-skip')
      loopWin.location = { hash: '#/', pathname: '/' }
      frames.shift()()
      const afterTick = loopSurface.hasAttribute('data-csf-skip')
      const tickingWhileMarked = frames.length
      loopSurface.removeAttribute('data-session-switching')
      observerCallback([{ attributeName: 'data-session-switching', target: loopSurface }])
      frames.shift()()
      const framesAfterRelease = frames.length
      loopDisposers[0]()

      check(
        'per-frame route watch stamps a draft whose marker was armed earlier and stops on release',
        beforeTick === false &&
          afterTick === true &&
          tickingWhileMarked === 1 &&
          framesAfterRelease === 0 &&
          cancelled === 0 &&
          loopSurface.hasAttribute('data-csf-skip') === false
      )
    } finally {
      globalThis.requestAnimationFrame = savedRaf
      globalThis.cancelAnimationFrame = savedCancel
      globalThis.MutationObserver = savedObserver
    }
  }

  const viewportLines = css.split('\n').filter(line => line.includes('aui_thread-viewport'))

  check(
    'every viewport selector excludes the HUD band (base, hold, draft skip, reduced-motion)',
    viewportLines.length === 4 && viewportLines.every(line => line.includes(':not([data-hud-shell] *)')),
    viewportLines.join(' | ')
  )

  const baseStart = css.indexOf(api.VIEWPORT) + api.VIEWPORT.length
  const base = css.slice(baseStart, css.indexOf('}', baseStart) + 1)

  check(
    'defaults: resting rule declares only the fade transition (360ms linear)',
    /^\s*\{\s*transition: opacity 360ms linear;\s*\}$/.test(base) && !base.includes('opacity: 0'),
    base.replace(/\s+/g, ' ').slice(0, 120)
  )

  const hold = css.slice(css.indexOf(api.SWITCHING) + api.SWITCHING.length)

  check(
    'hold rule hides instantly: no transition, opacity 0, no rise at the default 0 offset',
    /^\s*\{\s*transition: none;\s*opacity: 0;\s*\}/.test(hold.slice(0, hold.indexOf('}') + 1)),
    hold.split('\n').slice(0, 6).join(' ')
  )
  check(
    'a non-zero offset adds the rise to the default hold rule',
    /^\s*\{\s*transition: none;\s*opacity: 0;\s*translate: 0 6px;\s*\}/.test(
      api.buildCss({ ...api.PREF_DEFAULTS, translatePx: 6 }).split(api.SWITCHING)[1]?.trimStart().slice(0, 80) ?? ''
    )
  )
  check('no !important', !css.includes('!important'))
  check(
    'reduced motion turns the transition off',
    /@media \(prefers-reduced-motion: reduce\) \{\s*[^{]*\{\s*transition: none;\s*\}\s*\}/.test(css)
  )

  // Preference → stylesheet contract.
  check('duration 0 turns the effect off (no rules injected)', api.buildCss({ ...api.PREF_DEFAULTS, durationMs: 0 }) === '')

  const fadeOnly = api.buildCss({ durationMs: 300, translatePx: 0, easing: 'linear' })

  check(
    'offset 0 = pure fade: no translate declaration and no translate transition',
    fadeOnly.includes('transition: opacity 300ms linear;') && !fadeOnly.includes('translate:') && !fadeOnly.includes('translate,')
  )
  check('fade-only hold rule still blanks the transcript', /transition: none;\s*opacity: 0;\s*\}/.test(fadeOnly))
  check('negative offset sinks from above', api.buildCss({ ...api.PREF_DEFAULTS, translatePx: -8 }).includes('translate: 0 -8px;'))
  check(
    'easing reaches the transition',
    api.buildCss({ ...api.PREF_DEFAULTS, easing: 'ease-out' }).includes(
      'transition: opacity 360ms ease-out;'
    )
  )

  // Preference coercion: a hand-edited storage record must not poison the CSS.
  check(
    'duration clamps to 0..1000 and falls back on garbage',
    api.clampDuration(-5) === 0 &&
      api.clampDuration(9999) === 1000 &&
      api.clampDuration('240') === 240 &&
      api.clampDuration('abc') === 360 &&
      api.clampDuration('') === 360
  )
  check(
    'offset clamps to -24..24 and falls back on garbage',
    api.clampOffset(-99) === -24 &&
      api.clampOffset(99) === 24 &&
      api.clampOffset('-4') === -4 &&
      api.clampOffset('abc') === 0 &&
      api.clampOffset(null) === 0
  )
  check(
    'easing accepts only the three curves, else falls back to linear',
    api.normalizeEasing('linear') === 'linear' &&
      api.normalizeEasing('ease-out') === 'ease-out' &&
      api.normalizeEasing('steps(4)') === 'linear' &&
      api.normalizeEasing(undefined) === 'linear'
  )
  check(
    'readPrefsFrom(garbage) yields the defaults',
    JSON.stringify(api.readPrefsFrom({ durationMs: 'x', translatePx: {}, easing: 'bogus' })) ===
      JSON.stringify(api.PREF_DEFAULTS) && JSON.stringify(api.readPrefsFrom(null)) === JSON.stringify(api.PREF_DEFAULTS)
  )
  check(
    'easing options in the bundle match the accepted list',
    api.EASINGS.join(',') === 'ease,ease-out,linear' &&
      api.EASINGS.every(
        option =>
          typeof api.MESSAGES.zh.settings.easing[option] === 'string' &&
          typeof api.MESSAGES.en.settings.easing[option] === 'string'
      )
  )

  // Register contract: settings page, i18n, style injection, save → live CSS, dispose.
  const plugin = api.plugin
  const storageData = {}
  const calls = { i18n: 0, settings: null }
  const disposers = []
  const makeCtx = () => ({
    storage: {
      get: (key, fallback) => (key in storageData ? storageData[key] : fallback),
      set: (key, value) => { storageData[key] = value }
    },
    i18n: { register: () => { calls.i18n += 1; return () => {} } },
    registerSettingsPage: page => { calls.settings = page; return () => {} },
    onDispose: fn => disposers.push(fn)
  })

  plugin.register(makeCtx())

  check('register keeps the plugin id', plugin.id === 'chat-switch-fade')
  check('module register leaves i18n bundle registration to the veneer shell', calls.i18n === 0 && !source.includes('ctx.i18n.register('))
  check(
    'register no longer registers a page; the module exports its knobs block for the Veneer page',
    calls.settings === null && typeof plugin.settings === 'function'
  )
  check(
    'register injects the default stylesheet into a stable <style id>',
    created.length === 1 && created[0].id === 'chat-switch-fade-css' && created[0].textContent === css
  )

  // Saving one field lands in storage AND in the live <style>, without wiping the others.
  api.savePrefs({ durationMs: 320 })

  check(
    'save lands in storage clamped and re-renders the live stylesheet',
    storageData[api.PREF_KEY]?.durationMs === 320 &&
      storageData[api.PREF_KEY]?.translatePx === 0 &&
      created[0].textContent.includes('transition: opacity 320ms linear;')
  )

  api.savePrefs({ durationMs: 99999, translatePx: -999, easing: 'bogus' })

  check(
    'out-of-range and bogus values clamp before they reach the CSS',
    storageData[api.PREF_KEY]?.durationMs === 1000 &&
      storageData[api.PREF_KEY]?.translatePx === -24 &&
      storageData[api.PREF_KEY]?.easing === 'linear' &&
      created[0].textContent.includes('translate: 0 -24px;')
  )

  api.savePrefs({ durationMs: 0 })

  check('duration 0 empties the injected stylesheet (stock behaviour)', created[0].textContent === '')

  api.savePrefs(api.PREF_DEFAULTS)

  plugin.register(makeCtx())

  check(
    'a second register reuses the style element (no stacked duplicates)',
    created.length === 1 && disposers.length === 2 && created[0].textContent === css
  )

  disposers[0]()

  check('dispose removes the style element', created[0].removed === true)

  // Document-less host (tests / webapp): settings page + i18n still register, DOM untouched.
  const noDom = makeInstance(undefined)
  const noDomCalls = { i18n: 0, settings: null }
  const noDomDisposers = []
  let threw = false

  try {
    noDom.plugin.register({
      storage: { get: (key, fallback) => fallback, set() {} },
      i18n: { register: () => { noDomCalls.i18n += 1; return () => {} } },
      registerSettingsPage: page => { noDomCalls.settings = page; return () => {} },
      onDispose: fn => noDomDisposers.push(fn)
    })
  } catch {
    threw = true
  }

  check(
    'document-less host returns before touching the DOM (no page registered; i18n stays with the shell)',
    !threw && noDomDisposers.length === 0 && noDomCalls.settings === null && typeof noDom.plugin.settings === 'function' && noDomCalls.i18n === 0
  )
}


// ── 2f-veneer. veneer bundle: generated file, factories, sub-switch teardown ─────
function veneerChecks() {
  console.log('\n[logic] veneer · generated bundle, module switches, scoped teardown')

  const bundlePath = path.join(REPO, 'veneer', 'desktop', 'plugin.js')
  const source = fs.readFileSync(bundlePath, 'utf8')

  check('generated bundle matches veneer/src (rebuild with tools/build-veneer.mjs)', source === buildVeneer())
  for (const factory of [
    'createBubbleLayoutModule',
    'createBubbleProcessModule',
    'createSidebarToolkitModule',
    'createChatSwitchFadeModule'
  ]) {
    check(`bundle wraps ${factory} in its own factory scope`, source.includes(`function ${factory}() {`))
  }
  check('veneer declares its single settings page id', source.includes("id: 'prefs'"))
  for (const id of ['prefs-layout', 'prefs-process', 'prefs-sidebar', 'prefs-fade']) {
    check(`legacy settings page id ${id} is gone`, !source.includes(`id: '${id}'`))
  }
  check(
    'only the shell registers a settings page',
    (source.match(/ctx\.registerSettingsPage\(/g) || []).length === 1
  )

  // Drive the shell with stub module factories so switch → start/stop can be
  // asserted without a DOM. Everything the shell does at register time is real.
  const shellStart = source.indexOf('// ── veneer shell')
  const shellEnd = source.indexOf('// ── module: bubble-layout')
  check('veneer shell slice extracted', shellStart !== -1 && shellEnd > shellStart)
  if (shellStart === -1 || shellEnd <= shellStart) {
    return
  }
  const shell = source.slice(shellStart, shellEnd).replace('export default {', 'const plugin = {')
  const atomStub = initial => {
    let value = initial
    const listeners = new Set()

    return {
      get: () => value,
      set: next => {
        value = next
        listeners.forEach(fn => fn(value))
      },
      subscribe: fn => {
        listeners.add(fn)
        fn(value)

        return () => listeners.delete(fn)
      }
    }
  }
  const run = new Function(
    'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Checkbox', 'host', 'usePluginI18n', 'useValue',
    'createBubbleLayoutModule', 'createBubbleProcessModule', 'createSidebarToolkitModule', 'createChatSwitchFadeModule',
    `${shell}\nreturn { plugin, $switches, saveSwitches, readSwitches, VENEER_ID }`
  )
  const modState = {}
  const modFactory = ns => () => {
    const state = (modState[ns] = { starts: 0, stops: 0 })
    const settingsBlock = () => null

    settingsBlock.ns = ns

    return {
      messages: ns === 'process' ? undefined : { zh: { settings: {} }, en: { settings: {} } },
      settings: settingsBlock,
      register(scope) {
        state.starts += 1
        scope.onDispose(() => {
          state.stops += 1
        })
        state.eventOff = scope.onEvent('message.start', () => {})
      }
    }
  }
  const api = run(
    atomStub,
    v => [v, () => {}],
    (type, props) => ({ type, props }),
    (type, props) => ({ type, props }),
    () => null,
    () => null,
    { notify() {} },
    () => key => key,
    source => (source && typeof source.get === 'function' ? source.get() : source),
    modFactory('layout'), modFactory('process'), modFactory('sidebar'), modFactory('fade')
  )
  const storageData = {}
  const calls = { i18n: 0, pages: [], pluginDisposers: [] }
  const ctx = {
    storage: {
      get: (key, fallback) => (key in storageData ? storageData[key] : fallback),
      set: (key, value) => { storageData[key] = value },
      remove: key => { delete storageData[key] }
    },
    i18n: { register: bundles => { calls.i18n += 1; calls.bundles = bundles; return () => {} } },
    registerSettingsPage: page => { calls.pages.push(page); return () => {} },
    onEvent: () => () => {},
    onDispose: fn => calls.pluginDisposers.push(fn)
  }

  api.plugin.register(ctx)

  check('veneer registers one i18n bundle with all module namespaces',
    calls.i18n === 1 && Boolean(calls.bundles.zh.layout) && Boolean(calls.bundles.zh.sidebar) && Boolean(calls.bundles.zh.fade) && Boolean(calls.bundles.zh.veneer) && !calls.bundles.zh.process)

  // Shell i18n parity: leaf key sets must match across locales, and every key
  // the settings page reads (literal t('...') plus the per-module template
  // keys) must resolve to non-empty copy in BOTH locales.
  const shellText = (() => {
    const start = source.indexOf('const VENEER_MESSAGES = {')
    const end = source.indexOf('// ── preferences (ctx.storage)', start)

    return start === -1 || end === -1 ? '' : source.slice(start, end)
  })()
  const shellMessages = (() => {
    if (!shellText) {
      return null
    }

    try {
      return new Function(`${shellText}\nreturn VENEER_MESSAGES`)()
    } catch {
      return null
    }
  })()
  const shellRequired = [
    'intro',
    'enable',
    'button.save',
    'button.reset',
    'toast.saved',
    ...['layout', 'process', 'sidebar', 'fade'].flatMap(ns => [`switches.${ns}.label`, `switches.${ns}.hint`])
  ]
  const shellPage = (() => {
    const start = source.indexOf('// ── settings page')
    const end = source.indexOf('// ── module scope', start)

    return start === -1 || end === -1 ? '' : source.slice(start, end)
  })()
  const shellUsed = [...new Set([...shellPage.matchAll(/\bt\('([A-Za-z0-9_.]+)'/g)].map(match => match[1]))]
  const shellMissing = shellMessages
    ? [...new Set([...shellRequired, ...shellUsed])].filter(key => !hasCopy(shellMessages.zh, key) || !hasCopy(shellMessages.en, key))
    : shellRequired
  check(
    'the Veneer shell carries the same leaf key set in zh and en, and every key its settings page reads resolves in both',
    Boolean(shellMessages) &&
      JSON.stringify(leafPaths(shellMessages.zh).sort()) === JSON.stringify(leafPaths(shellMessages.en).sort()) &&
      shellUsed.length >= 5 &&
      shellMissing.length === 0,
    shellMissing.join(', ') || `${shellUsed.length} literal keys`
  )
  // Manifest sanity: folded description shape and the stated defaults match the
  // module PREF_DEFAULTS (tokens a prose edit must keep true).
  const manifest = fs.readFileSync(path.join(REPO, 'veneer', 'plugin.yaml'), 'utf8')
  const manifestCheck = (() => {
    const lines = manifest.split(/\r?\n/)
    const nameOk = /^name: veneer$/m.test(manifest)
    const versionOk = /^version: "\d+\.\d+\.\d+"$/m.test(manifest)
    const descStart = lines.findIndex(line => line === 'description: >-')
    let shapeOk = descStart !== -1
    const desc = []

    if (descStart !== -1) {
      for (let i = descStart + 1; i < lines.length; i += 1) {
        const line = lines[i]

        // next top-level mapping key ends the folded block; anything else
        // (tab, missing indent, a column-0 line without a key colon) must be a
        // 2-space continuation (a tab or missing indent is malformed, not a stop)
        if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(line)) {
          break
        }

        if (line.includes('\t') || (line.trim() !== '' && !/^  \S/.test(line))) {
          shapeOk = false
        }

        desc.push(line.trim())
      }
    }

    // one phrase per module: a substring token can survive deleting one of two
    // occurrences (the description carries 'linear' twice)
    const expectedPhrases = [
      'bubble-layout tints the user bubble with 2%',
      'newest-turn entry animation (260 ms, 10 px rise, snap',
      'bubble-process line height 16 px',
      'project expand-collapse tween 180 ms linear',
      'cubic-bezier(0.45, 0, 0.55, 1) and ease-in',
      'chat-switch fade 360 ms, offset 0, linear'
    ]
    const text = desc.join(' ').replace(/\s+/g, ' ')
    const missingDefaults = expectedPhrases.filter(phrase => !text.includes(phrase))

    return {
      ok: nameOk && versionOk && shapeOk && desc.length > 0 && missingDefaults.length === 0,
      missingDefaults
    }
  })()
  check(
    'plugin.yaml carries name/version and a folded description stating the current module defaults',
    manifestCheck.ok,
    manifestCheck.missingDefaults.join(', ')
  )

  check(
    'veneer contributes its settings page',
    calls.pages[0].id === 'prefs' && calls.pages[0].title === 'Veneer' && calls.pages.filter(page => page.title === 'Veneer').length === 1
  )
  check('all four modules start by default', ['layout', 'process', 'sidebar', 'fade'].every(ns => modState[ns].starts === 1 && modState[ns].stops === 0))

  // The Veneer page carries each module's knobs block under its own switch: a
  // block shows while the switch is on and disappears once it is switched off.
  const renderedBlocks = () => {
    const element = calls.pages[0].render()
    const blocks = []
    const walk = node => {
      if (!node) {
        return
      }

      if (Array.isArray(node)) {
        node.forEach(walk)

        return
      }

      if (typeof node !== 'object') {
        return
      }

      if (typeof node.type === 'function' && node.type.ns) {
        blocks.push(node.type.ns)
      }

      walk(node.props?.children)
    }

    walk(element.type(element.props))

    return blocks
  }
  const initialBlocks = renderedBlocks()
  check(
    'the Veneer page renders every enabled module knobs block',
    ['layout', 'process', 'sidebar', 'fade'].every(ns => initialBlocks.includes(ns)) && initialBlocks.length === 4,
    JSON.stringify(initialBlocks)
  )

  api.saveSwitches({ layout: false })
  check('disabling layout stops only layout', modState.layout.stops === 1 && modState.process.stops === 0 && modState.sidebar.stops === 0 && modState.fade.stops === 0)
  check('switches persist under the veneer storage key', storageData['switches']?.layout === false && storageData['switches']?.process === true)
  const blocksAfterLayoutOff = renderedBlocks()
  check(
    'a switched-off module knobs block is hidden on the Veneer page',
    !blocksAfterLayoutOff.includes('layout') &&
      ['process', 'sidebar', 'fade'].every(ns => blocksAfterLayoutOff.includes(ns)) &&
      blocksAfterLayoutOff.length === 3,
    JSON.stringify(blocksAfterLayoutOff)
  )
  api.saveSwitches({ layout: true })
  check('re-enabling layout starts it again without touching the others', modState.layout.starts === 2 && modState.layout.stops === 1 && modState.process.starts === 1 && modState.sidebar.starts === 1)
  api.saveSwitches({ process: false, sidebar: false, fade: false })
  check('turning the rest off stops each module', modState.process.stops === 1 && modState.sidebar.stops === 1 && modState.fade.stops === 1 && modState.layout.stops === 1)

  for (const dispose of calls.pluginDisposers) {
    dispose()
  }
  check('plugin dispose stops every active module and unsubscribes', modState.layout.stops === 2 && modState.process.stops === 1)

  // Legacy prefs: a missing veneer record falls back to the standalone plugin's key.
  const legacyStore = {}
  globalThis.window = {
    localStorage: {
      getItem: key => (key in legacyStore ? legacyStore[key] : null),
      setItem: () => {},
      removeItem: () => {}
    }
  }
  legacyStore['hermes.plugin.bubble-layout.prefs'] = JSON.stringify({ accentStrength: 42 })
  const scopeSource = source.slice(source.indexOf('function readLegacyPrefs('), source.indexOf('// ── register'))
  const makeScope = new Function(`${scopeSource}\nreturn createModuleScope`)()
  const offs = []
  const realCtx = { storage: ctx.storage, onDispose: () => {}, registerSettingsPage: () => () => {} }
  const scope = makeScope(realCtx, 'layout', 'bubble-layout', offs)
  check('legacy standalone prefs are read when the veneer record is absent', scope.storage.get('prefs', {}).accentStrength === 42)
  scope.storage.set('prefs', { accentStrength: 7 })
  check('saving writes the namespaced veneer key, not the legacy key', storageData['layout.prefs']?.accentStrength === 7)
  check('the namespaced read wins over the legacy fallback afterwards', scope.storage.get('prefs', {}).accentStrength === 7)

  // Cleanup bookkeeping: a fired timeout must drop its entry off the module list, or
  // streaming's ~6 timers/s grew one array of dead closures for the whole session.
  const pendingTimers = new Map()
  let timerSeq = 0
  const timerCtx = {
    storage: ctx.storage,
    onDispose: () => {},
    setTimeout: (fn) => {
      const id = ++timerSeq
      pendingTimers.set(id, fn)
      return () => { pendingTimers.delete(id) }
    }
  }
  const timerOffs = []
  const timerScope = makeScope(timerCtx, 'layout', 'bubble-layout', timerOffs)
  timerScope.setTimeout(() => {}, 10)
  check('a pending timeout is tracked on the module list', timerOffs.length === 1, String(timerOffs.length))
  pendingTimers.get(1)()
  check('a fired timeout leaves no dead cleanup behind', timerOffs.length === 0, String(timerOffs.length))
  timerScope.setTimeout(() => {}, 10)
  const cancel = timerScope.setTimeout(() => {}, 10)
  cancel()
  check('a cancelled timeout drops its own entry too', timerOffs.length === 1, String(timerOffs.length))
  delete globalThis.window
}

// ── 2g. plugin-importer · profile picker (shipped source) ────────────────────
function pluginImporterChecks() {
  console.log('\n[logic] plugin-importer · profile picker (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'plugin-importer', 'desktop', 'plugin.js'), 'utf8')
  const rowsBlock = extract(source, ['function halfState', 'function readDecisions'])

  check('halfState + pythonRows extracted from the shipped source', Boolean(rowsBlock))
  if (!rowsBlock) {
    return
  }

  const t = key => key
  const jsx = (type, props, key) => ({ type, props, key })
  const { pythonRows } = new Function('t', 'jsx', `${rowsBlock}\nreturn { pythonRows }`)(t, jsx)

  const perProfile = pythonRows(t, {
    copied: true,
    files: 2,
    target: '/a/plugins/x',
    profiles: [
      { name: 'fronter', target: '/a/plugins/x', copied: true, existed: false, files: 2 },
      { name: 'ops', target: '/b/plugins/x', copied: false, existed: true, files: 0, inPlace: true }
    ]
  })
  check(
    'one python row per checked profile, keyed by profile name',
    perProfile.length === 2 && perProfile[0].key === 'python-fronter' && perProfile[1].key === 'python-ops',
    JSON.stringify(perProfile.map(row => row.key))
  )
  check(
    'copied fresh target reads as newly copied',
    perProfile[0] && String(perProfile[0].props.children).includes('result.copied'),
    String(perProfile[0] && perProfile[0].props.children)
  )
  check(
    'in-place target is reported as skipped, not copied',
    perProfile[1] && String(perProfile[1].props.children).includes('result.inPlace'),
    String(perProfile[1] && perProfile[1].props.children)
  )
  const legacy = pythonRows(t, { copied: true, files: 1, target: '/a/plugins/x' })
  check(
    'a payload without profiles still renders one legacy row',
    legacy.length === 1 && legacy[0].key === 'python' && String(legacy[0].props.children).includes('/a/plugins/x'),
    JSON.stringify(legacy)
  )
  const emptyProfiles = pythonRows(t, { copied: true, files: 1, target: '/a/plugins/x', profiles: [] })
  check(
    'an empty profiles list falls back to the single legacy row',
    emptyProfiles.length === 1 && emptyProfiles[0].key === 'python',
    JSON.stringify(emptyProfiles)
  )

  const toggleBlock = extract(source, ['const toggleProfile = name =>', 'const pick = async'])
  check('toggleProfile extracted from the shipped source', Boolean(toggleBlock))
  if (toggleBlock) {
    const runToggle = new Function('setPicked', 'name', `${toggleBlock}\nreturn toggleProfile(name)`)
    let state = ['fronter']
    const toggle = name =>
      runToggle(nextOrFn => {
        state = typeof nextOrFn === 'function' ? nextOrFn(state) : nextOrFn
      }, name)

    toggle('ops')
    check('toggling adds the profile', JSON.stringify(state) === JSON.stringify(['fronter', 'ops']), JSON.stringify(state))
    toggle('fronter')
    check('toggling again removes it', JSON.stringify(state) === JSON.stringify(['ops']), JSON.stringify(state))
  }

  const stripped = stripJsComments(source)
  check(
    'settings page loads the profile list from its own backend',
    stripped.includes("restDoor('/profiles', { method: 'GET'")
  )
  check(
    'default selection is the request\'s own profile',
    stripped.includes('setPicked(activeName ? [activeName] : [])')
  )
  check(
    'import posts the checked profiles, falling back to a bare directory without them',
    stripped.includes('picked.length > 0 ? { directory, profiles: picked } : { directory }')
  )
  check(
    'empty selection is refused before the request (only once the list loaded)',
    /if \(profilesLoaded && !profilesError && picked\.length === 0\) \{\s*setError\(t\('error\.noProfile'\)\)/.test(stripped)
  )
  check(
    'each profile checkbox drives the shared toggle',
    stripped.includes('onCheckedChange: () => toggleProfile(p.name)')
  )
  check(
    'import waits for the profile list to settle before posting',
    stripped.includes('const profilesPending = !profilesLoaded && !profilesError') &&
      /if \(busy \|\| profilesPending\) \{\s*return\s*\}/.test(stripped) &&
      stripped.includes('disabled: busy || !dir.trim() || profilesPending')
  )

  const messages = MESSAGESBlock(source)
  const newKeys = [
    'settings.profilesLabel',
    'settings.profilesHint',
    'settings.profilesLoading',
    'settings.profilesEmpty',
    'settings.profilesFailed',
    'settings.profilesFallback',
    'settings.profileCurrent',
    'error.noProfile',
    'result.inPlace'
  ]
  const zhPaths = messages ? leafPaths(messages.raw.zh) : []
  const enPaths = messages ? leafPaths(messages.raw.en) : []
  const missingCopy = messages
    ? newKeys.filter(key => !hasCopy(messages.raw.zh, key) || !hasCopy(messages.raw.en, key))
    : newKeys
  check(
    'both locales carry every new string and the same key set',
    Boolean(messages) &&
      missingCopy.length === 0 &&
      JSON.stringify([...zhPaths].sort()) === JSON.stringify([...enPaths].sort()),
    missingCopy.length > 0 ? `missing: ${missingCopy.join(', ')}` : `zh ${zhPaths.length} keys / en ${enPaths.length} keys`
  )

  const usedKeys = [...new Set([...stripped.matchAll(/\bt\('([A-Za-z0-9_.]+)'/g)].map(match => match[1]))]
  const missingUsed = messages
    ? usedKeys.filter(key => !hasCopy(messages.raw.zh, key) || !hasCopy(messages.raw.en, key))
    : usedKeys
  check(
    'every literal t() key in the shipped source resolves in both locales',
    Boolean(messages) && usedKeys.length > 0 && missingUsed.length === 0,
    missingUsed.join(', ') || `${usedKeys.length} keys`
  )

  const resultBlock = extract(source, ['function halfState', 'function SettingsPage'])
  check('ResultView extracted from the shipped source', Boolean(resultBlock))
  if (resultBlock) {
    const { ResultView } = new Function(
      'usePluginI18n',
      'ID',
      'host',
      'MONO',
      'MUTED',
      'ERROR_STYLE',
      'jsx',
      'jsxs',
      `${resultBlock}\nreturn { ResultView }`
    )(() => key => key, 'plugin-importer', {}, {}, {}, {}, jsx, jsx)
    const pendingTree = ResultView({
      result: {
        directory: '/in',
        items: [
          {
            name: 'alpha',
            desktop: { copied: true, existed: false, files: 1, target: '/d/alpha' },
            python: {
              copied: true,
              files: 1,
              target: '/p/alpha',
              profiles: [{ name: 'ops', target: '/p/alpha', copied: true, existed: false, files: 1 }]
            }
          }
        ],
        enable: { enabled: ['alpha'], failed: [], gateway_reloaded: false, pendingReload: ['ops'] }
      }
    })
    const pendingText = treeText(pendingTree)
    check(
      'pendingReload names the profiles that still need a gateway restart',
      pendingText.includes('result.gatewayNotReloaded (ops)'),
      pendingText
    )
    check(
      'per-profile python rows render inside the result view',
      pendingText.includes('result.python · ops: result.copied — /p/alpha'),
      pendingText
    )
    const reloadedText = treeText(
      ResultView({
        result: {
          directory: '/in',
          items: [],
          enable: { enabled: ['alpha'], failed: [], gateway_reloaded: true, pendingReload: [] }
        }
      })
    )
    check(
      'reloaded gateway renders no restart notice',
      !reloadedText.includes('result.gatewayNotReloaded'),
      reloadedText
    )
  }
}

/** Leaf key paths of a locale object: nested string/function values only. */
function leafPaths(node, prefix = '') {
  const paths = []

  for (const [key, value] of Object.entries(node || {})) {
    const path = prefix ? `${prefix}.${key}` : key

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      paths.push(...leafPaths(value, path))
    } else if ((typeof value === 'string' && value.trim() !== '') || typeof value === 'function') {
      paths.push(path)
    }
  }

  return paths
}

/** True when the locale carries a non-empty string (or parameterized function) at the dot path. */
function hasCopy(locale, path) {
  let node = locale

  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, part)) {
      return false
    }

    node = node[part]
  }

  return (typeof node === 'string' && node.trim() !== '') || typeof node === 'function'
}

/** Rendered text of a stubbed jsx tree. */
function treeText(node) {
  if (node === null || node === undefined || node === false) {
    return ''
  }

  if (typeof node === 'string' || typeof node === 'number') {
    return String(node)
  }

  if (Array.isArray(node)) {
    return node.map(treeText).join('\n')
  }

  if (typeof node === 'object' && node.props) {
    return treeText(node.props.children)
  }

  return ''
}

/** The MESSAGES literal parsed per locale, plus its rendered text for error details. */
function MESSAGESBlock(source) {
  const start = source.indexOf('const MESSAGES = {')
  const end = source.indexOf('\nlet storage = null')

  if (start === -1 || end === -1) {
    return null
  }

  try {
    const value = new Function(`${source.slice(start, end)}\nreturn MESSAGES`)()
    const flatten = node =>
      Object.values(node)
        .map(child => (typeof child === 'function' ? child('X') : typeof child === 'object' ? flatten(child) : String(child)))
        .join('\n')

    return { raw: value, zh: flatten(value.zh), en: flatten(value.en) }
  } catch {
    return null
  }
}

// ── run ──────────────────────────────────────────────────────────────────────
for (const id of targets) {
  if (!plugins.includes(id)) {
    fail(`${id}: no <id>/desktop/plugin.js in this repo`)

    continue
  }

  staticChecks(id)
}

if (targets.includes('veneer')) {
  bubbleProcessChecks()
}

if (targets.includes('veneer')) {
  bubbleLayoutChecks()
}

if (targets.includes('veneer')) {
  sidebarToolkitChecks()
}

if (targets.includes('veneer')) {
  chatSwitchFadeChecks()
}

if (targets.includes('veneer')) {
  veneerChecks()
}

if (targets.includes('plugin-importer')) {
  pluginImporterChecks()
}

if (targets.includes('git-ops')) {
  await gitopsChipChecks()
  await gitopsBranchMenuChecks()
  await gitopsRemoteBranchMenuChecks()
  gitopsCopyChecks()
  gitopsSearchExpandChecks()
  await gitopsBrowserChecks()
  await gitopsPaneLoopChecks()
  await gitopsScanOwnershipChecks()
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}`)
process.exit(failures === 0 ? 0 : 1)
