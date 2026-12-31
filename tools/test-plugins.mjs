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
 *   node tools/test-plugins.mjs veneer     # one plugin
 *   node tools/test-plugins.mjs --python   # include Python fixtures and API checks
 *
 * The live-app half cannot run headless (a packaged build exposes no CDP): a
 * plugin writes `console.error('[<tag>] …')` from inside itself and you grep
 * `$HERMES_HOME/logs/desktop.log`. See the plugin READMEs for that recipe.
 */
import { execFileSync } from 'node:child_process'
import { buildVeneer } from './veneer-bundle.mjs'
import { checkDesktop } from './check-desktop.mjs'
import fs from 'node:fs'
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

  // Parse from stdin so concurrent checks never share or delete a probe file.
  try {
    checkDesktop(id, source)
    pass('parses as an ES module')
    pass('imports resolve in the plugin loader')
  } catch (error) {
    fail(error.message)
  }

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
  const dashboard = path.join(dir, 'dashboard', 'manifest.json')
  if (fs.existsSync(dashboard)) {
    const data = JSON.parse(fs.readFileSync(dashboard, 'utf8'))
    const version = /^version:\s*["']?([^"'\s#]+)/m.exec(manifest)?.[1]
    check('dashboard name and version match the package', data.name === id && data.version === version)
  }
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

// ── 2e-1b. git-ops · the coding-status-bar review click is redirected to the pane ──
/**
 * The composer's coding status bar (above the input) calls core's toggleReview from three
 * targets: the leading branch glyph, the branch-name button and the ±/↑↓ counts button. The
 * plugin hijacks exactly those clicks in the CAPTURE phase and instead reveals its own pane —
 * or flashes it when it is already on screen. The SHIPPED listener and helpers are driven here
 * against a stub DOM: the row's kebab, its session-branches chip and the copy button must keep
 * their own verbs, and a modified click, a right click or a host without `revealPane` must pass
 * through untouched (so core's native target still works there).
 */
function gitopsReviewRedirectChecks() {
  console.log('\n[logic] git-ops · coding-bar review click → git-ops pane (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const openStart = source.indexOf('function openGitPane() {')
  const openEnd = openStart < 0 ? -1 : source.indexOf('\n}\n', openStart)
  const redirectStart = source.indexOf('const REVIEW_ROW_SELECTOR')
  const installAt = source.indexOf('function installReviewRedirect(')
  const redirectEnd = installAt < 0 ? -1 : source.indexOf('\n}\n', installAt)

  if (openStart < 0 || openEnd < 0 || redirectStart < 0 || installAt < 0 || redirectEnd < 0) {
    fail('could not extract openGitPane / the review-redirect block')

    return
  }
  const openCode = source.slice(openStart, openEnd + 2)
  const redirectCode = source.slice(redirectStart, redirectEnd + 2)
  // The pane id lives on its own one-line const (a template literal): take the line verbatim.
  const idAt = source.indexOf('\nconst GIT_PANE_ID = ')
  const idLine = idAt < 0 ? '' : source.slice(idAt + 1, source.indexOf('\n', idAt + 1))

  check(
    'the flash targets the pane root marked data-gitops="pane"',
    source.includes("'data-gitops': 'pane',") &&
      /return jsxs\('div', \{\s*className: 'flex h-full flex-col gap-2 overflow-x-hidden overflow-y-auto p-3 text-sm',[\s\S]{0,160}'data-gitops': 'pane',/.test(source)
  )
  check('register() installs the review redirect', /\n    installReviewRedirect\(ctx\)\n/.test(source))
  check('the pane id line is readable for the harness', idLine.includes('GIT_PANE_ID') && idLine.includes('pane'))

  const build = ({ visible = false, hasReveal = true, reduced = false, accent = ' #123456 ' } = {}) => {
    const state = {
      visible, revealed: [], listeners: [], removed: [], disposers: [], anims: [], cancels: 0,
      prevented: 0, stopped: 0
    }
    const panes = []

    const node = (tag, cls, parent) => {
      const n = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        classes: String(cls || '').split(' ').filter(Boolean),
        parentElement: parent || null,
        children: [],
        getClientRects: () => [{ width: 10, height: 10 }],
        closest(sel) {
          for (let at = n; at; at = at.parentElement) {
            if (sel === 'button' ? at.tagName === 'BUTTON' : sel.startsWith('.') && at.classes.includes(sel.slice(1))) return at
          }

          return null
        },
        contains(other) {
          for (let at = other; at; at = at.parentElement) if (at === n) return true

          return false
        },
        animate(keyframes, options) {
          state.anims.push({ node: n, keyframes, options })

          return { cancel: () => { state.cancels += 1 } }
        }
      }

      n.classList = { contains: c => n.classes.includes(c) }
      if (parent) parent.children.push(n)

      return n
    }

    const row = node('div', 'group/status-row status-row coding-status-bar min-h-7')
    const leading = node('span', 'status-row-icon flex size-3.5', row)
    const glyph = node('button', 'flex size-3.5 items-center justify-center', leading)
    const content = node('div', 'status-row-content flex', row)
    const identity = node('div', 'flex min-w-0 flex-1 items-center gap-1', content)
    const branch = node('button', 'contents', identity)
    const branchText = node('span', 'min-w-0 truncate', branch)
    const chip = node('button', 'flex shrink-0 items-center gap-0.5', identity)
    const kebab = node('button', 'pointer-events-none size-4 shrink-0', identity)
    const counts = node('button', 'contents', content)
    const countsText = node('span', 'ml-auto', counts)
    const outside = node('button', 'contents', node('div', 'other-row'))

    panes.push(node('div', 'flex h-full flex-col gap-2 overflow-x-hidden overflow-y-auto p-3 text-sm'))

    const doc = {
      addEventListener(type, fn, capture) { state.listeners.push({ type, fn, capture }) },
      removeEventListener(type, fn, capture) { state.removed.push({ type, fn, capture }) },
      querySelectorAll(sel) { return sel === '[data-gitops="pane"]' ? panes : [] }
    }
    const win = { matchMedia: () => ({ matches: reduced }) }
    const gcs = () => ({ getPropertyValue: key => (key === '--ui-accent' ? accent : '') })
    const host = { notify: () => {} }
    if (hasReveal) host.revealPane = id => state.revealed.push(id)
    const ctx = { onDispose: fn => { state.disposers.push(fn) } }
    const api = new Function(
      'ID', 'document', 'window', 'getComputedStyle', 'host', 'PANE_VISIBLE', 'console',
      `${idLine}\n${openCode}\n${redirectCode}\nreturn { installReviewRedirect, flashGitPane, isReviewTrigger }`
    )('git-ops', doc, win, gcs, host, { get: () => state.visible }, { warn() {} })
    api.installReviewRedirect(ctx)
    const listener = state.listeners[0]
    const click = (target, extra = {}) => {
      const event = {
        defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
        target, ...extra,
        preventDefault() { state.prevented += 1 },
        stopPropagation() { state.stopped += 1 }
      }
      if (listener) listener.fn(event)

      return event
    }

    return { state, click, branchText, countsText, glyph, chip, kebab, counts, outside, branch }
  }

  {
    const h = build()
    const { state, click } = h
    check('one capture-phase click listener is installed on document',
      state.listeners.length === 1 && state.listeners[0].type === 'click' && state.listeners[0].capture === true)
    check('the listener is torn down through ctx.onDispose', state.disposers.length === 1)
    if (state.disposers.length === 1) {
      state.disposers[0]()
      check('disposing removes the same listener',
        state.removed.length === 1 && state.removed[0].fn === state.listeners[0].fn && state.removed[0].capture === true)
    }

    click(h.branchText)
    check('a branch-name click is hijacked and reveals the pane',
      state.prevented === 1 && state.stopped === 1 && state.revealed.join() === 'git-ops:pane')

    state.revealed = []
    state.prevented = 0
    click(h.countsText)
    check('a diff-counts click is hijacked and reveals the pane',
      state.prevented === 1 && state.revealed.join() === 'git-ops:pane')

    state.revealed = []
    state.prevented = 0
    click(h.glyph)
    check('the leading branch glyph is hijacked too', state.prevented === 1 && state.revealed.join() === 'git-ops:pane')

    state.revealed = []
    state.prevented = 0
    click({ nodeType: 3, parentElement: h.branchText })
    check('a text-node target resolves through parentElement', state.prevented === 1 && state.revealed.length === 1)

    for (const [name, target] of [['row kebab', h.kebab], ['session-branches chip', h.chip], ['a contents button outside the row', h.outside]]) {
      state.prevented = 0
      state.stopped = 0
      state.revealed = []
      click(target)
      check(`a ${name} click passes through untouched`, state.prevented === 0 && state.stopped === 0 && state.revealed.length === 0)
    }

    state.prevented = 0
    state.revealed = []
    click(h.branchText, { button: 2 })
    click(h.branchText, { ctrlKey: true })
    click(h.branchText, { metaKey: true })
    check('right / modifier clicks stay native', state.prevented === 0 && state.revealed.length === 0)
  }

  {
    const h = build({ visible: true })
    const { state, click } = h
    click(h.branchText)
    check('a visible pane is flashed instead of re-revealed', state.revealed.length === 0 && state.anims.length === 1)
    check('the flash is a repeated alternate ring in the theme accent', state.anims.length === 1 &&
      state.anims[0].options.iterations === 4 && state.anims[0].options.direction === 'alternate' &&
      state.anims[0].keyframes.some(k => String(k.boxShadow).includes('#123456')))
    check('the flash animation targets the pane root', state.anims.length === 1 && state.anims[0].node.classes.includes('p-3'))

    click(h.branchText)
    check('a second click restarts the flash cleanly', state.anims.length === 2 && state.cancels === 1)
  }

  {
    const h = build({ visible: true, reduced: true })
    h.click(h.branchText)
    check('prefers-reduced-motion suppresses the flash', h.state.anims.length === 0 && h.state.revealed.length === 0)
  }

  {
    const h = build({ visible: true, accent: '' })
    h.click(h.branchText)
    check('no theme accent falls back to a literal ring colour',
      h.state.anims.length === 1 && h.state.anims[0].keyframes.some(k => String(k.boxShadow).includes('rgb(0, 83, 253)')))
  }

  {
    const h = build({ hasReveal: false })
    h.click(h.branchText)
    check('a host without revealPane leaves the native click alone', h.state.prevented === 0 && h.state.anims.length === 0)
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

// ── 2e-4. git-ops · the branch-remote menu inside the pane (shipped source) ──
/**
 * The row above the branch switchers: it quotes the remote a push resolves to (or 「无远端」),
 * reads /remotes on mount and again when the menu opens — never by a timer — names a push/pull
 * split in the header and on the row that answers it, posts exactly one /remote for a pick
 * (then re-reads the list), and toasts the switch or the refusal's message.
 */
async function gitopsRemoteMenuChecks() {
  console.log('\n[logic] git-ops · branch-remote menu in the pane (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const menu = extract(source, ['function RemoteMenu(', '\nfunction GitPane() {'])
  const stroke = line('STROKE')
  const muted = line('MUTED')
  const encLine = line('enc')

  if (!menu || !stroke || !muted || !encLine) {
    fail('could not extract RemoteMenu / STROKE / MUTED / enc')

    return
  }

  const listing = {
    path: '/w/repo', branch: 'main',
    active: { push: 'origin', pull: 'origin' },
    remotes: [
      { name: 'origin', url: 'https://example.com/repo.git', push: true, pull: true },
      { name: 'github', url: 'https://example.com/other.git', push: false, pull: false }
    ]
  }
  const splitListing = {
    path: '/w/repo', branch: 'main',
    active: { push: 'origin', pull: 'github' },
    remotes: [
      { name: 'origin', url: 'https://example.com/repo.git', push: true, pull: false },
      { name: 'github', url: 'https://example.com/other.git', push: false, pull: true }
    ]
  }

  const build = ({ repo = '/w/repo', disabled = false, onFetch = null } = {}) => {
    const state = { notified: [], calls: [], changed: [] }
    const host = { notify: message => state.notified.push(message) }
    const hooks = []
    let at = 0

    const api = async (route, body) => {
      state.calls.push({ route, body })
      if (onFetch) return onFetch(route, body)

      return route.startsWith('/remotes')
        ? listing
        : { path: repo, branch: 'main', remote: 'github', upstream: 'github/main', push_remote: 'github' }
    }
    const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => Object.is(value, b[index]))
    const slot = init => {
      const index = at++
      if (!(index in hooks)) hooks[index] = init()

      return hooks[index]
    }
    const useState = initial => {
      const box = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))

      return [box.value, next => { box.value = typeof next === 'function' ? next(box.value) : next }]
    }
    const useRef = initial => slot(() => ({ current: initial }))
    const useCallback = (fn, deps) => {
      const box = slot(() => ({ fn, deps, ready: true }))

      if (box.deps === undefined || !sameDeps(deps, box.deps)) {
        box.fn = fn
        box.deps = deps
      }

      return box.fn
    }
    const useEffect = (fn, deps) => {
      const box = slot(() => ({ deps: undefined, cleanup: null }))

      if (box.deps === undefined || !sameDeps(deps, box.deps)) {
        box.deps = deps
        if (typeof box.cleanup === 'function') box.cleanup()
        box.cleanup = fn()
      }
    }
    const part = name => (props, key) => ({ type: name, props, key })
    const MenuItem = part('DropdownMenuItem')
    const t = (key, ...args) => {
      const value = ({
        'remote.menu': 'switch-remote', 'remote.none': 'no-remote', 'remote.loading': 'remote-loading',
        'remote.empty': 'no-remotes', 'remote.mismatch': 'push-pull-split',
        'remote.push': 'push-side', 'remote.pull': 'pull-side',
        'remote.switched': name => `switched:${name}`,
        'remote.switchFailed': why => `failed:${why}`,
        'branch.failed': 'failed', 'chip.label': 'Git'
      })[key] ?? key

      return typeof value === 'function' ? value(...args) : value
    }

    const rendered = new Function(
      'ID', 'host', 'usePluginI18n', 'jsx', 'jsxs', 'Codicon', 'console', 'api',
      'useState', 'useRef', 'useCallback', 'useEffect',
      'DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem',
      `${[stroke, muted, encLine, menu].join('\n')}\nreturn { RemoteMenu }`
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
    const props = { repo, cwd: repo, disabled, onChanged: data => state.changed.push(data) }
    const render = () => {
      at = 0

      return (tree = rendered.RemoteMenu({ ...props }))
    }
    const trigger = () => tree.props.children[0].props.children
    const content = () => tree.props.children[1]
    const flatten = node => !node || typeof node !== 'object'
      ? []
      : [node, ...(Array.isArray(node.props?.children)
        ? node.props.children.flatMap(flatten)
        : node.props?.children ? flatten(node.props.children) : [])]
    const rows = () => flatten(content()).filter(child => child.type === MenuItem)
    const body = () => content().props.children[1]
    const labelOf = () => trigger().props.children[1].props.children
    const headerStatus = () => content().props.children[0].props.children[1].props.children

    return { state, props, render, trigger, content, rows, body, labelOf, headerStatus }
  }
  const tick = () => new Promise(done => setTimeout(done, 0))
  const settle = async () => { for (let i = 0; i < 4; i += 1) await tick() }

  {
    const ctx = build()
    ctx.render()
    check('the remote row reads /remotes on mount, before any click',
      ctx.state.calls.length === 1
        && ctx.state.calls[0].route === '/remotes?repo=%2Fw%2Frepo&cwd=%2Fw%2Frepo',
      JSON.stringify(ctx.state.calls))
    ctx.render()
    check('the row says it is reading while the list is in flight', ctx.labelOf() === 'remote-loading',
      ctx.labelOf())
    await settle()
    ctx.render()
    check('the row quotes the remote a push resolves to', ctx.labelOf() === 'origin', ctx.labelOf())
    check('no split tag when push and pull agree', ctx.headerStatus() === '', ctx.headerStatus())
    ctx.render().props.onOpenChange(true)
    await settle()
    ctx.render()
    check('opening the menu re-reads the remote list', ctx.state.calls.length === 2,
      JSON.stringify(ctx.state.calls))
  }

  {
    const ctx = build()
    ctx.render()
    await settle()
    ctx.render().props.onOpenChange(true)
    await settle()
    ctx.render()
    check('every configured remote is a row', ctx.rows().length === 2, `${ctx.rows().length} rows`)
    const rows = ctx.rows()
    check('the current remote is checked and not clickable, the other is clickable',
      rows[0].props.disabled === true && rows[0].props.children[0].props.name === 'check'
        && rows[1].props.disabled === false && rows[1].props.children[0].props.name === 'cloud')
    check('rows with agreeing push and pull carry no side tag',
      rows[0].props.children[2] === null && rows[1].props.children[2] === null)

    rows[1].props.onSelect()
    await settle()
    const posts = ctx.state.calls.filter(call => call.route === '/remote')
    check('a pick posts exactly one /remote for that remote',
      posts.length === 1 && posts[0].body.repo === '/w/repo'
        && posts[0].body.remote === 'github' && posts[0].body.cwd === '/w/repo',
      JSON.stringify(ctx.state.calls))
    check('a pick toasts the switch and reports it through onChanged',
      ctx.state.notified.length === 1 && ctx.state.notified[0].message === 'switched:github'
        && ctx.state.notified[0].kind === 'success'
        && ctx.state.changed.length === 1 && ctx.state.changed[0].remote === 'github',
      JSON.stringify([ctx.state.notified, ctx.state.changed]))
    check('a pick closes the menu and re-reads the list',
      ctx.render().props.open === false
        && ctx.state.calls.filter(call => call.route.startsWith('/remotes')).length === 3,
      JSON.stringify(ctx.state.calls.map(call => call.route)))
  }

  {
    const ctx = build({
      onFetch: route => (route.startsWith('/remotes') ? splitListing : { remote: 'github' })
    })
    ctx.render()
    await settle()
    ctx.render()
    check('a push/pull split is named in the header and on the row that answers it',
      ctx.labelOf() === 'origin' && ctx.headerStatus() === 'push-pull-split'
        && ctx.rows()[0].props.children[2].props.children === 'push-side'
        && ctx.rows()[1].props.children[2].props.children === 'pull-side',
      `${ctx.labelOf()} ${ctx.headerStatus()}`)
    check('neither side of a split row is the current remote while the two disagree',
      ctx.rows().every(row => row.props.disabled === false))
  }

  {
    const ctx = build({ disabled: true })
    ctx.render()
    await settle()
    ctx.render().props.onOpenChange(true)
    await settle()
    check('a busy pane opens no remote menu',
      ctx.state.calls.length === 1 && ctx.render().props.open === false,
      JSON.stringify(ctx.state.calls))
  }

  {
    const ctx = build({
      onFetch: route => {
        if (route.startsWith('/remotes')) return listing

        throw new Error('boom')
      }
    })
    ctx.render()
    await settle()
    ctx.render().props.onOpenChange(true)
    await settle()
    ctx.render()
    ctx.rows()[1].props.onSelect()
    await settle()
    check('a refused pick toasts the reason, keeps the menu open and reports no change',
      ctx.state.notified[0]?.kind === 'error'
        && ctx.state.notified[0]?.message === 'failed:boom'
        && ctx.state.changed.length === 0
        && ctx.render().props.open === true,
      JSON.stringify([ctx.state.notified, ctx.state.changed]))
  }

  {
    const ctx = build({
      onFetch: () => {
        throw new Error('nope')
      }
    })
    ctx.render()
    await settle()
    ctx.render()
    check('a failed read is shown instead of an empty list',
      ctx.headerStatus() === 'failed' && ctx.body().props.children === 'nope',
      `${ctx.headerStatus()} ${JSON.stringify(ctx.body().props.children)}`)
  }

  {
    const ctx = build({
      onFetch: route => (route.startsWith('/remotes')
        ? { path: '/w/repo', branch: 'main', active: { push: '', pull: '' }, remotes: [] }
        : null)
    })
    ctx.render()
    await settle()
    ctx.render().props.onOpenChange(true)
    await settle()
    ctx.render()
    check('a repo with no remote configured says so',
      ctx.labelOf() === 'no-remote' && ctx.rows().length === 0
        && ctx.body().props.children === 'no-remotes',
      `${ctx.labelOf()} ${JSON.stringify(ctx.body().props.children)}`)
  }

  {
    const ctx = build({ repo: '' })
    ctx.render()
    await settle()
    ctx.render()
    check('without a repo the row says no remote and reads nothing',
      ctx.state.calls.length === 0 && ctx.labelOf() === 'no-remote', ctx.labelOf())
  }

  // Wiring on the comment-stripped source: the row sits in the pane above the branch switchers,
  // gated by the same busy/pending latch as every other mutation entry point.
  {
    const live = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    check('the pane mounts RemoteMenu with the repo, cwd, busy gate and refresh hook',
      /jsx\(RemoteMenu, \{\s*repo: repoReady && status \? repo : '',\s*cwd: base,\s*disabled,\s*onBusy: onBranchBusy,\s*onChanged: afterBranchChange/
        .test(live) && live.includes('${repo}:remote-pick:${status?.branch}:${status?.upstream}'))
  }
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
  const open = extract(source, ['async function openWithSystem(repo, path) {', '\n// ── scoped timers'])

  const openRules = extract(source, ['function openWithRule(suffix, editor) {', '\n// A rendered page is not something'])
  if (!prefLine || !prefsSrc || !parse || !predicate || !deleted || !open || !openRules) {
    fail('could not extract PREF_DEFAULTS / prefs / parseSuffixes / openWith rules / isBrowserFile / isDeletedCode / openWithSystem')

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
      'openWithSystem',
      ['let ctxRef = null', open, 'return { openWithSystem, setCtx: next => { ctxRef = next } }'].join('\n')
    )

    if (opened) {
      const { openWithSystem, setCtx } = opened
      const sep = String.fromCharCode(92)

      setCtx(osCtx)
      const winRoot = ['D:', 'repo', 'ui'].join(sep) + sep

      check('a page opens on a Windows root', (await openWithSystem(winRoot, 'page.html')) === true)
      check(
        'the trailing separator is stripped',
        state.opened[0] === ['D:', 'repo', 'ui'].join(sep) + '/page.html',
        state.opened[0]
      )
      check('a file: URL is never used', !String(state.opened[0]).startsWith('file:'), state.opened[0])

      state.opened.length = 0
      await openWithSystem('/home/me/repo', 'a/b.html')
      check('a POSIX root is left alone', state.opened[0] === '/home/me/repo/a/b.html', state.opened[0])

      // Containment: the pane does the join itself, so it is the boundary that reaches the shell.
      state.opened.length = 0
      check('a parent segment is refused', (await openWithSystem('/repo', '../x.html')) === false)
      check('a backslash parent segment is refused',
        (await openWithSystem(['D:', 'repo'].join(sep), ['..', 'x.html'].join(sep))) === false)
      check('an absolute path is refused', (await openWithSystem('/repo', '/etc/x.html')) === false)
      check('a drive-qualified path is refused', (await openWithSystem(['D:', 'repo'].join(sep), 'C:/x.html')) === false)
      check('an empty root is refused', (await openWithSystem('', 'x.html')) === false)
      check('an empty path is refused', (await openWithSystem('/r', '')) === false)
      check('nothing reached the OS for a refused path', state.opened.length === 0, state.opened.join())

      setCtx(null)
      check('no OS door answers false', (await openWithSystem('/r', 'x.html')) === false)

      setCtx(osCtx)
      state.threw = true
      check('a throwing shell answers false', (await openWithSystem('/r', 'x.html')) === false)

      state.threw = false
      state.answer = false
      check('a refused open answers false', (await openWithSystem('/r', 'x.html')) === false)
    }
  }

  {
    let record = {}
    let written = null
    let atomValue = {}
    const prefs = build(
      'readPrefs / savePrefs',
      [openRules, 'let store = null', prefsSrc,
       'return { readPrefs, savePrefs, PREF_DEFAULTS, setStore: next => { store = next } }'].join('\n'),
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

      // 点击变更行的首选方式同样是封闭集合：存了什么就只能走那三个门之一。
      record = {}
      check('the row-click choice defaults to TortoiseGit',
        prefs.readPrefs().changeClick === 'tgit', prefs.readPrefs().changeClick)
      record = { changeClick: 'diff' }
      check('a saved row-click choice is read back', prefs.readPrefs().changeClick === 'diff', prefs.readPrefs().changeClick)
      record = { changeClick: 'bogus' }
      check('an unknown row-click choice falls back to the default',
        prefs.readPrefs().changeClick === prefs.PREF_DEFAULTS.changeClick, prefs.readPrefs().changeClick)
      record = {}
      check('savePrefs keeps a valid row-click choice', prefs.savePrefs({ changeClick: 'editor' }).changeClick === 'editor')
      check('savePrefs rejects an unknown row-click choice',
        prefs.savePrefs({ changeClick: 'nope' }).changeClick === prefs.PREF_DEFAULTS.changeClick,
        String(prefs.savePrefs({ changeClick: 'nope' }).changeClick))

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
    (code.match(/isBrowserFile\(path, browserSuffixes\) && await openWithSystem\(repo, path\)/g) || []).length === 2
  )
  {
    // Per piece, inside the handler: assert the guard and the browser call live in the
    // changed-file row, without pinning one exact spelling that any reformat would red.
    const at = code.indexOf('const openItem = useCallback(')
    const openBody = at < 0 ? '' : code.slice(at, code.indexOf('}, [repo, base', at))

    check('the changed-file row is found for the wiring check', Boolean(openBody))
    check('the changed-file row guards on the deletion code', openBody.includes('isDeletedCode(code)'))
    check('the changed-file row keeps its browser door', openBody.includes('isBrowserFile(path, browserSuffixes)'))
    check('the changed-file row still calls the opener', openBody.includes('openWithSystem(repo, path)'))
  }
  {
    // The search tree lists whatever /files returns, and that answer keeps a tracked path deleted
    // from the work tree. The pane therefore subtracts the status-reported deletions before the
    // tree is built, or a deleted .html row promises the browser and opens nothing.
    const at = code.indexOf('const deletedPaths = useMemo(')
    const memo = at < 0 ? '' : code.slice(at, code.indexOf('const repoReady', at))

    check('the pane collects the deleted paths', Boolean(memo))
    check('the deleted set comes from the status codes', memo.includes('isDeletedCode(f.code)'))
    check('tree and search share a deletion-filtered listing and count',
      code.includes('fileList.filter((path) => !deletedPaths.has(path) || replacements.has(path))') &&
      code.includes('all: onDisk,') && code.includes('return onDisk.filter(') &&
      code.includes("t('search.count', onDisk.length, visibleFiles.length)"))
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

// ── 2f-1. git-ops · open-folder button (shipped source) ──────────────────────
/**
 * The button beside Refresh opens the selected repo's folder: the renderer OS door gets the
 * bare absolute directory (shell.openPath opens it), never a `file:` URL (which only reveals
 * the item in its parent here). A host without that door, an empty path, a throwing shell or
 * a refused open answers false so the pane can report a toast instead of failing silently.
 */
async function gitopsOpenFolderChecks() {
  console.log('\n[logic] git-ops · open-folder button (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const code = stripJsComments(source)
  const open = extract(source, ['async function openDirectory(path) {', '\n// ── scoped timers'])

  if (!open) {
    fail('could not extract openDirectory from the plugin source')

    return
  }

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
  let built = null
  try {
    built = new Function(
      `let ctxRef = null\n${open}\nreturn { openDirectory, setCtx: next => { ctxRef = next } }`
    )()
  } catch (error) {
    fail(`openDirectory slice did not evaluate: ${error.message}`)
  }

  if (built) {
    const { openDirectory, setCtx } = built
    const sep = String.fromCharCode(92)
    const winDir = ['D:', 'GitGame', 'NationalHistory'].join(sep)

    setCtx(osCtx)
    check('a selected repo directory is handed to the OS door', (await openDirectory(winDir)) === true,
      JSON.stringify(state.opened))
    check('the path is bare, never a file: URL', state.opened[0] === winDir && !/^file:/i.test(state.opened[0]),
      state.opened[0])
    state.opened.length = 0
    check('surrounding whitespace is stripped', (await openDirectory('  /home/me/repo  ')) === true
      && state.opened[0] === '/home/me/repo', state.opened[0])
    state.opened.length = 0
    check('an empty path is refused without a call', (await openDirectory('')) === false
      && (await openDirectory(null)) === false && state.opened.length === 0)

    setCtx(null)
    check('no OS door answers false', (await openDirectory(winDir)) === false)
    setCtx({ os: {} })
    check('a host without openExternal answers false', (await openDirectory(winDir)) === false)

    setCtx(osCtx)
    state.threw = true
    check('a throwing shell answers false', (await openDirectory(winDir)) === false)
    state.threw = false
    state.answer = false
    check('a refused open answers false', (await openDirectory(winDir)) === false)
  }

  check('the button opens the selected repo and disables without one',
    /const openRepoFolder = useCallback\(async \(\) => \{[\s\S]{0,220}openDirectory\(repo\)[\s\S]{0,140}\}, \[repo, t, toast\]\)/.test(code)
      && code.includes('onClick: () => void openRepoFolder(),')
      && code.includes('title: repoReady ? t(\'tip.openFolder\', repo) : undefined,')
      && code.includes("children: t('button.openFolder')"))
  check('a failed open reports a toast instead of failing silently',
    code.includes("if (!await openDirectory(repo)) toast(t('toast.folderFailed', repo), 'error')"))

  {
    const enAt = source.indexOf('\n  en: {')
    const zh = enAt < 0 ? '' : source.slice(source.indexOf('  zh: {'), enAt)
    const en = enAt < 0 ? '' : source.slice(enAt)

    for (const [label, bundle] of [['zh', zh], ['en', en]]) {
      check(`the ${label} bundle carries the open-folder labels`,
        /\bopenFolder: '/.test(bundle) && /\bopenFolder: \(path\) =>/.test(bundle)
          && /\bfolderFailed: \(path\) =>/.test(bundle))
    }
  }
}

/** The rows' OS-default door: a file opens in the app the OS associates with it, a directory
 *  in the file manager. Same renderer door as the repo "open folder" button
 *  (`ctx.os.openExternal`, bare absolute path), wired on every changed-file row and every
 *  search-tree row (directories included) — never on a deleted row (nothing on disk). */
function gitopsOpenPathChecks() {
  console.log('\n[logic] git-ops · open-with-default-app button (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const code = stripJsComments(source)

  check('the shared handler delegates to the OS-default door',
    /async function openWithSystem\(repo, path\)/.test(code) &&
      /const openWithDefault = useCallback\(async \(path, isDir\) => \{[\s\S]{0,900}await openWithSystem\(repo, path\)/.test(code))
  check('a refused open reports a toast instead of failing silently',
    code.includes("if (!await openWithSystem(repo, path)) toast(t('toast.openWithFailed', path), 'error')"))
  check('a row click on the button never triggers the row own click',
    /function OpenPathButton\(\{ isDir, onOpen, path \}\)[\s\S]{0,400}onClick: \(e\) => \{\s*e\.stopPropagation\(\)/.test(code))
  check('the button label follows its row being a directory',
    code.includes("const label = t(isDir ? 'tip.openDir' : 'tip.openWith')"))
  check('both lists render the shared open button',
    (code.match(/jsx\(OpenPathButton, \{/g) || []).length === 2)
  check('a deleted changed-file row carries no open button',
    code.includes('isDeletedCode(f.code) ? null : jsx(OpenPathButton, { path: f.path, onOpen: onOpenWith })'))
  check('a tree row hands its isDir flag to the button',
    code.includes('jsx(OpenPathButton, { path: it.path, isDir: it.isDir, onOpen: onOpenWith })'))
  // Trailing \b on every identifier: a plain prefix substring let `openWithDefault2` pass.
  check('the pane passes the handler to both lists',
    /onOpen: openItem, onOpenWith: openWithDefault\b/.test(code) &&
      /onOpen: openInEditor,\s*\n\s*onOpenWith: openWithDefault\b/.test(code))
  check('both lists destructure the handler prop and forward it',
    /function FileList\(\{[^}]*\bonOpenWith\b[^}]*\}\)/.test(code) &&
      /function SearchList\(\{[^}]*\bonOpenWith\b[^}]*\}\)/.test(code) &&
      (code.match(/onOpen: onOpenWith\b/g) || []).length === 2)

  // Parsed, not substring-matched: a commented-out key never becomes an own property, so
  // this check cannot be satisfied by dead text left in the bundle.
  {
    const start = source.indexOf('const MESSAGES = {')
    const stop = source.indexOf('\nasync function api(path, body) {')
    const literal = start < 0 || stop < 0 ? '' : source.slice(start, stop)
    let messages = null
    try {
      messages = new Function(`${literal}\nreturn MESSAGES`)()
    } catch (error) {
      fail(`the MESSAGES literal did not evaluate: ${error.message}`)
    }

    if (messages) {
      for (const locale of ['zh', 'en']) {
        const tip = messages[locale] && messages[locale].tip
        const toast = messages[locale] && messages[locale].toast
        check(`the ${locale} bundle carries the open-with labels`,
          Boolean(tip) && typeof tip.openWith === 'string' && tip.openWith.length > 0 &&
            typeof tip.openDir === 'string' && tip.openDir.length > 0 &&
            Boolean(toast) && typeof toast.openWithFailed === 'function' &&
            toast.openWithFailed('X').length > 0)
      }
    }
  }

  // Same CSS-only hover reveal as the copy button — a Tailwind group-hover reveal is dead in
  // the app, so neither right-hand button may fall back to one. The reveal rule must carry
  // pointer-events: auto, or the button fades in and every click lands on the row underneath.
  const css = (/const CSS = `([\s\S]*?)`/.exec(source)?.[1] ?? '').replace(/\$\{[^}]*\}/g, 'ease')
  const reveal = /\.gitops-row:hover \.gitops-reveal,\s*\n\.gitops-row:focus-within \.gitops-reveal,\s*\n\.gitops-reveal\[data-copied='true'\] \{([^}]*)\}/.exec(css)?.[1] ?? ''
  check('the open button shares the CSS-only hover reveal',
    reveal.includes('pointer-events: auto') && reveal.includes('opacity: 1') &&
      /\.gitops-reveal \{[^}]*pointer-events: none;/.test(css))
  check('no right-hand button class relies on a group-hover variant',
    !/group-hover/.test(css) &&
      ![...source.matchAll(/className: '([^']*)'/g)].some((m) => m[1].includes('group-hover')))
}

// ── 2f-1b. git-ops · per-suffix editor on the open button (shipped source) ─────
/**
 * The row's right-hand open button reads a per-suffix editor list (`Settings ▸ Plugins`, one
 * row = suffix + a dropdown of the concrete editors). A mapped suffix opens through the backend
 * /open door with that editor; anything else — and a directory, whatever its name — stays the
 * OS default app. The stored record is a list of { suffix, editor } rows; the coercing reader
 * still accepts the legacy 'suffix=editor' string once and drops every junk entry, so what
 * reaches /open is always one of the three editors the route validates.
 */
function gitopsOpenWithChecks() {
  console.log('\n[logic] git-ops · per-suffix editor on the open button (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')
  const code = stripJsComments(source)
  const line = name => {
    const at = source.indexOf(`\nconst ${name} = `)

    return at < 0 ? null : source.slice(at + 1, source.indexOf('\n', at + 1))
  }
  const choicesLine = line('EDITOR_CHOICES')
  const openChoicesLine = line('OPEN_EDITOR_CHOICES')
  const rulesSrc = extract(source, ['function openWithRule(suffix, editor) {', '\n// A rendered page is not something'])
  const prefsSrc = extract(source, ['const PREF_KEY', "/** '.meta, *.asset'"])

  if (!choicesLine || !openChoicesLine || !rulesSrc || !prefsSrc) {
    fail('could not extract EDITOR_CHOICES / OPEN_EDITOR_CHOICES / openWithRule / normalizeOpenWithRules / openEditorFor / prefs')

    return
  }

  const build = (label, body, params = {}) => {
    try {
      return new Function(...Object.keys(params), body)(...Object.values(params))
    } catch (error) {
      fail(`${label} — the sliced source did not evaluate: ${error.message}`)

      return null
    }
  }

  const api = build(
    'openWithRule / normalizeOpenWithRules / openEditorFor',
    [choicesLine, openChoicesLine, rulesSrc,
     'return { normalizeOpenWithRules, openEditorFor, OPEN_EDITOR_CHOICES }'].join('\n')
  )

  if (api) {
    const { normalizeOpenWithRules, openEditorFor, OPEN_EDITOR_CHOICES } = api

    check('the mapping only names concrete editors',
      JSON.stringify(OPEN_EDITOR_CHOICES) === '["winc","vscode","visualstudio"]', JSON.stringify(OPEN_EDITOR_CHOICES))
    check('an absent or junk record yields no rules',
      normalizeOpenWithRules([]).length === 0 && normalizeOpenWithRules(undefined).length === 0 &&
        normalizeOpenWithRules(42).length === 0 && normalizeOpenWithRules({ suffix: '.cs' }).length === 0)

    const list = normalizeOpenWithRules([{ suffix: '.cs', editor: 'vscode' }, { suffix: '.md', editor: 'visualstudio' }])
    check('a stored rule list is kept',
      list.length === 2 && list[0].suffix === '.cs' && list[0].editor === 'vscode' &&
        list[1].suffix === '.md' && list[1].editor === 'visualstudio')
    const tidy = normalizeOpenWithRules([{ suffix: ' *.CS ', editor: ' VSCODE ' }, { suffix: 'py', editor: 'winc' }])
    check('suffix case, a star, spaces and a missing dot are normalised',
      tidy.length === 2 && tidy[0].suffix === '.cs' && tidy[0].editor === 'vscode' && tidy[1].suffix === '.py')
    check('junk rows are dropped',
      normalizeOpenWithRules([
        { suffix: '', editor: 'vscode' },
        { suffix: '.cs', editor: 'vim' },
        { suffix: '.cs', editor: 'auto' },
        { suffix: '.a/b', editor: 'winc' },
        null, 'x', []
      ]).length === 0)
    const dedupe = normalizeOpenWithRules([{ suffix: '.cs', editor: 'vscode' }, { suffix: '.CS', editor: 'winc' }])
    check('a repeated suffix keeps its first row', dedupe.length === 1 && dedupe[0].editor === 'vscode', JSON.stringify(dedupe))

    // The record used to be one string; it must still read as a list.
    const legacy = normalizeOpenWithRules('.cs=vscode, .md=visualstudio')
    check('the legacy string record migrates to the list form',
      legacy.length === 2 && legacy[0].suffix === '.cs' && legacy[1].suffix === '.md' && legacy[1].editor === 'visualstudio')
    check('legacy junk entries are dropped too',
      normalizeOpenWithRules('vscode, .x/y=winc, .cs=vim, *.PY=WINC').length === 1 &&
        normalizeOpenWithRules('*.PY=WINC')[0].suffix === '.py')

    const map = normalizeOpenWithRules([
      { suffix: '.cs', editor: 'vscode' },
      { suffix: '.g.cs', editor: 'winc' },
      { suffix: '.md', editor: 'visualstudio' }
    ])
    check('a mapped suffix picks its editor', openEditorFor('src/app.cs', map) === 'vscode')
    check('the match ignores case', openEditorFor('SRC/App.CS', map) === 'vscode')
    check('the longest configured suffix wins', openEditorFor('src/app.g.cs', map) === 'winc')
    check('an unmapped suffix falls through', openEditorFor('src/readme.txt', map) === null)
    check('a mapped .md opens in its editor', openEditorFor('docs/a.md', map) === 'visualstudio')
    check('a lookalike suffix is not matched', openEditorFor('a.cs.bak', map) === null)
    check('a non-list map fails closed',
      openEditorFor('a.cs', undefined) === null && openEditorFor('a.cs', null) === null && openEditorFor('a.cs', 'a.cs=vscode') === null)
    check('a missing path maps nothing', openEditorFor('', map) === null && openEditorFor(null, map) === null)
  }

  {
    let record = {}
    let written = null
    let atomValue = {}
    const prefs = build(
      'readPrefs / savePrefs (openWith)',
      [rulesSrc, 'let store = null', prefsSrc,
       'return { readPrefs, savePrefs, PREF_DEFAULTS, setStore: next => { store = next } }'].join('\n'),
      { console: { warn() {} }, atom: () => ({ get: () => atomValue, set: value => { atomValue = value } }) }
    )

    if (prefs) {
      prefs.setStore({
        get: (key, dflt) => ({ ...dflt, ...record }),
        set: (key, value) => {
          written = value
          record = value
        }
      })
      record = {}
      check('the mapping defaults to an empty list', Array.isArray(prefs.readPrefs().openWith) && prefs.readPrefs().openWith.length === 0,
        JSON.stringify(prefs.readPrefs().openWith))
      record = { openWith: [{ suffix: '.cs', editor: 'vscode' }] }
      check('a saved rule list is read back',
        JSON.stringify(prefs.readPrefs().openWith) === '[{"suffix":".cs","editor":"vscode"}]',
        JSON.stringify(prefs.readPrefs().openWith))
      record = { openWith: '.cs=vscode, .md=winc' }
      const migrated = prefs.readPrefs().openWith
      check('a legacy string record reads as a rule list',
        Array.isArray(migrated) && migrated.length === 2 && migrated[0].suffix === '.cs' && migrated[1].editor === 'winc',
        JSON.stringify(migrated))
      record = { openWith: 42 }
      check('a non-list mapping falls back to the empty list',
        Array.isArray(prefs.readPrefs().openWith) && prefs.readPrefs().openWith.length === 0, String(prefs.readPrefs().openWith))
      record = {}
      const saved = prefs.savePrefs({ openWith: [{ suffix: ' .MD ', editor: 'WINC' }, { suffix: '', editor: 'winc' }] })
      check('savePrefs persists the normalised list',
        written && Array.isArray(written.openWith) && written.openWith.length === 1 &&
          written.openWith[0].suffix === '.md' && written.openWith[0].editor === 'winc', JSON.stringify(written && written.openWith))
      check('savePrefs drops a blank row before storing', saved.openWith.length === 1)
      const legacySave = prefs.savePrefs({ openWith: '.cs=vscode' })
      check('a legacy string handed to savePrefs is stored as a list',
        Array.isArray(legacySave.openWith) && legacySave.openWith.length === 1 && legacySave.openWith[0].suffix === '.cs',
        JSON.stringify(legacySave.openWith))
      const partial = prefs.savePrefs({ pollSeconds: 30 })
      check('a partial save keeps the mapping',
        Array.isArray(partial.openWith) && partial.openWith.length === 1 && partial.openWith[0].suffix === '.cs', JSON.stringify(partial.openWith))
      const reset = prefs.savePrefs(prefs.PREF_DEFAULTS)
      check('the reset path clears the mapping', Array.isArray(reset.openWith) && reset.openWith.length === 0, JSON.stringify(reset.openWith))
    }
  }

  {
    const at = code.indexOf('const openWithDefault = useCallback(')
    const body = at < 0 ? '' : code.slice(at, code.indexOf('}, [repo, base,', at))

    check('the handler is found for the wiring check', Boolean(body))
    check('the handler takes the directory flag from the button', body.includes('async (path, isDir) =>'))
    check('a directory never takes the editor mapping', body.includes('isDir ? null : openEditorFor(path, prefs.openWith)'))
    check('a mapped file opens through the backend /open door',
      body.includes("api('/open', { repo, path, cwd: base || repo, editor })"))
    check('the handler still falls back to the OS default', body.includes('await openWithSystem(repo, path)'))
  }
  check('the open button hands its isDir flag to the handler', code.includes('void onOpen(path, isDir)'))
  check('the settings page edits rows of the list, not one text field',
    code.includes('...draft.openWith.map((rule, index) =>') && !code.includes('value: draft.openWith'))
  check('a row edits its suffix and picks its editor from the concrete set',
    code.includes('onChange: (e) => setRule(index, { suffix: e.target.value })') &&
      code.includes('jsx(EditorPicker, { value: rule.editor') &&
      /function EditorPicker\(\{ value, onPick \}\)[\s\S]{0,1400}OPEN_EDITOR_CHOICES\.map\(/.test(code))
  check('the page offers add / edit / done / delete',
    code.includes('onClick: addRule') && code.includes('onClick: () => setEditing(index)') &&
      code.includes('onClick: () => setEditing(-1)') && code.includes('onClick: () => removeRule(index)'))
  check('done, save and reset all collapse the open row',
    (code.match(/setEditing\(-1\)/g) || []).length === 3 &&
      /setDraft\(clean\)\s*\n\s*setEditing\(-1\)/.test(code) &&
      code.includes('setDraft(savePrefs(PREF_DEFAULTS)); setEditing(-1)'))

  {
    const enAt = source.indexOf('\n  en: {')
    const zh = enAt < 0 ? '' : source.slice(source.indexOf('  zh: {'), enAt)
    const en = enAt < 0 ? '' : source.slice(enAt)
    const has = (bundle, key) => new RegExp(`\\b${key}:`).test(bundle)
    const keys = ['openWithLabel', 'openWithHint', 'openWithSuffix', 'openWithUnnamed',
      'openWithAdd', 'openWithEdit', 'openWithDone', 'openWithDelete']

    for (const [label, bundle] of [['zh', zh], ['en', en]]) {
      const missing = keys.filter((key) => !has(bundle, key))
      check(`the ${label} bundle carries every open-by-suffix label`, missing.length === 0, missing.join())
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
  const css = (/const CSS = `([\s\S]*?)`/.exec(source)?.[1] ?? '').replace(/\$\{[^}]*\}/g, 'ease')
  const stateDriven = [...source.matchAll(/setHovered\(/g)].length
  const rowClasses = [...source.matchAll(/className: 'gitops-row /g)].length
  const sharedButtons = [...source.matchAll(/jsx\(CopyPathButton, \{ path: [a-z.]+ \}\)/g)].length
  const nameButtons = [...source.matchAll(/jsx\(CopyNameButton, \{ path: [a-z.]+ \}\)/g)].length

  check('no list keeps hover state in React', stateDriven === 0, `found ${stateDriven}`)
  check('both rows carry the CSS hover scope class', rowClasses === 2, `found ${rowClasses}`)
  check('both lists render the shared copy button', sharedButtons === 2, `found ${sharedButtons}`)
  check('both lists render the name-only copy button', nameButtons === 2, `found ${nameButtons}`)
  check('the copy reveal is pure CSS on row hover/focus',
    /\.gitops-row:hover \.gitops-reveal,\s*\n\.gitops-row:focus-within \.gitops-reveal,\s*\n\.gitops-reveal\[data-copied='true'\] \{[^}]*opacity: 1;[^}]*pointer-events: auto;/.test(css) &&
      /\.gitops-reveal \{[^}]*opacity: 0;[^}]*pointer-events: none;/.test(css))
  check('a click answers with a copied state that reverts',
    source.includes('children: copied ? jsx(CheckIcon, {}) : jsx(Icon, {})')
      && source.includes("jsx(CopyButton, { icon: CopyIcon, text: path, tip: 'tip.copyPath' })")
      && source.includes("jsx(CopyButton, { icon: NameIcon, text: baseName(path), tip: 'tip.copyName' })")
      && /const COPIED_MS = \d+/.test(source)
      && source.includes("'data-copied': copied ? 'true' : 'false'"))
  check(
    'no copy button relies on a Tailwind group-hover reveal',
    !/group-hover/.test(source),
    'a group-hover reveal is dead in the app'
  )
  check(
    'copyText still writes through the SDK clipboard helper',
    /function copyText\(text\)[\s\S]{0,300}writeClipboardText\(text\)/.test(source)
  )
  {
    const slice = extract(source, ['function baseName(path) {', '\n}\n'])
    let fn = null
    try { fn = slice ? new Function(`${slice}\n}\nreturn baseName`)() : null } catch { fn = null }
    check('the name button copies the last path segment, no directory',
      Boolean(fn) &&
        fn('Packages/Foo/Bar.cs') === 'Bar.cs' &&
        fn('Assets/Data/config.json') === 'config.json' &&
        fn('vendor/') === 'vendor' &&
        fn('README.md') === 'README.md' &&
        fn('') === '')
  }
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
      closedRule.includes('grid-template-rows 140ms') &&
      closedRule.includes('contain: layout paint;')
  )
  check(
    'the open state grows the row to the content height and fades in',
    openRule.includes('grid-template-rows: 1fr;') &&
      openRule.includes('opacity: 1;') &&
      openRule.includes('grid-template-rows 220ms')
  )
  check(
    'closed hides the subtree from focus/a11y only after the close transition',
    closedRule.includes('visibility: hidden;') &&
      closedRule.includes('visibility 0s linear 140ms') &&
      openRule.includes('visibility: visible;') &&
      openRule.includes('visibility 0s;')
  )
  check(
    'closed pulls back the flex gap without animating a second layout property',
    closedRule.includes('margin-top: -0.5rem;') &&
      !closedRule.includes('margin-top 140ms') &&
      !openRule.includes('margin-top 220ms') &&
      openRule.includes('margin-top: 0;')
  )
  check(
    'the inner content fades and slides in behind the row transition',
    /\.gitops-search-content \{[^}]*opacity: 0;[^}]*transform: translateY\(-6px\);[^}]*transition:/.test(css) &&
      /\.gitops-search-body\[data-open='true'\] \.gitops-search-content \{[^}]*opacity: 1;[^}]*transform: none;[^}]*200ms ease 30ms/.test(css)
  )
  check(
    'chevron and rows share the same motion vocabulary',
    /\.gitops-chevron \{[^}]*transition: transform 180ms ease;/.test(css) &&
      /\.gitops-row \{[^}]*transition: background-color 90ms ease-out;/.test(css) &&
      /\.gitops-repo-row \{[^}]*transition: background-color 120ms ease-out, border-color 120ms ease-out;/.test(css)
  )
  check(
    'the clipping child collapses to zero (min-height 0 + overflow hidden)',
    /\.gitops-search-body > \* \{[^}]*min-height: 0;[^}]*overflow: hidden;/.test(css)
  )
  check(
    'prefers-reduced-motion turns the transitions off in both states',
    reduced.includes('.gitops-search-body,') &&
      reduced.includes(".gitops-search-body[data-open='true']") &&
      reduced.includes('.gitops-search-content,') &&
      reduced.includes('.gitops-chevron,') &&
      reduced.includes('.gitops-reveal {') &&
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
      /children: jsxs\('div', \{ className: 'gitops-search-content flex flex-col gap-1 px-0\.5 pb-1'/.test(source)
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
      source.includes('ctx.onDispose(() => { if (ctxRef === ctx) style.remove() })')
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

  const S = { workspace: '', repos: [], status: 'none', statusError: '', picked: [], repo: '', diff: null, message: '',
    fileList: [], searchOpen: false, searchTerm: '', searchSuffix: '' }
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
    setDiff: mk('diff'), setMessage: mk('message'),
    setFileList: mk('fileList'), setSearchOpen: mk('searchOpen'),
    setSearchTerm: mk('searchTerm'), setSearchSuffix: mk('searchSuffix')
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
  const repoRef = { current: '' }
  const refreshSeq = { current: 0 }
  const diffSeq = { current: 0 }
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
  const selectSrc = source.slice(source.indexOf('  const selectRepo = useCallback('), source.indexOf('  const refresh = useCallback(async (target, at,'))
  const selectRepo = new Function(
    'useCallback', 'repoRef', 'diffSeq', 'setDiff', 'setStatus', 'setStatusError', 'setMessage', 'setPicked',
    'setRepo', '$paneStatus', 'setDiscardRequest', 'selectionSeq', 'firstStatus', 'lastSig', 'refreshedAt',
    `${selectSrc}\nreturn selectRepo`
  )((fn) => fn, repoRef, diffSeq, setters.setDiff, setters.setStatus, setters.setStatusError, setters.setMessage,
    setters.setPicked, setters.setRepo, paneStatus, () => {}, { current: 0 }, {}, {}, {})
  const scanSeq = { current: 0 }
  const useEffect = (cb, depsArr) => { registered = { cb, deps: depsArr } }
  const render = new Function(
    'cwd', 'sessionKey', 'sessionId', 'scan', 'base', 'repos', 'loadedFor', 'cwdCache', 'host',
    'setWorkspace', 'setStatus', 'setStatusError', 'setPicked', 'setRepos', 'setRepo', 'setDiff',
    'setMessage', '$paneStatus', 'useEffect', 'console',
    'manual', 'lastSession', 'setManual',
    'setFileList', 'setSearchOpen', 'setSearchTerm', 'setSearchSuffix', 'repoRef', 'refreshSeq',
    'diffSeq', 'scanSeq', 'setScanning', 'selectRepo',
    `${mount}\n;return null`)

  const renderOnce = () => {
    registered = null
    render(props.cwd, props.sessionKey, props.sessionId, scan, S.workspace || props.cwd, S.repos,
      loadedFor, cwdCache, host, setters.setWorkspace, setters.setStatus, setters.setStatusError,
      setters.setPicked, setters.setRepos, setters.setRepo, setters.setDiff, setters.setMessage,
      paneStatus, useEffect, { warn() {} },
      manualVal, lastSession, setManual,
      setters.setFileList, setters.setSearchOpen, setters.setSearchTerm, setters.setSearchSuffix,
      repoRef, refreshSeq, diffSeq, scanSeq, () => {}, selectRepo)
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

  // 切项目/会话清掉搜索状态：旧仓库的文件列表、搜索词与展开状态不能带进新项目。
  S.fileList = ['C:/ws/four/a.js']
  S.searchTerm = 'old'
  S.searchOpen = true
  repoRef.current = 'C:/ws/four'
  diffSeq.current = 0
  const refreshSeqBefore = refreshSeq.current
  infoCwds.set('s6', 'C:/ws/six')
  props = { cwd: 'C:/ws/six', sessionKey: 's6', sessionId: 's6' }
  wake()
  await settle()
  check('a workspace switch clears the search box and file list',
    S.fileList.length === 0 && S.searchTerm === '' && S.searchOpen === false,
    `fileList=${S.fileList.length} term=${S.searchTerm} open=${S.searchOpen}`)
  check('the switch bumps exactly one refresh token, clears repoRef and drops the dialog answer',
    refreshSeq.current === refreshSeqBefore + 1 && repoRef.current === '' && diffSeq.current === 1,
    `seq ${refreshSeqBefore}->${refreshSeq.current} repo=${repoRef.current} diff=${diffSeq.current}`)

  // Poll gate: a hidden pane schedules nothing and asks git for nothing; a visible one runs its
  // first tick at once. The module's own scopedTimeout/statusSig are replaced by stubs.
  const pollRun = (paneVisible, refreshImpl = null) => {
    const state = { timers: 0, calls: 0, delays: [], next: null }
    const refresh = async () => {
      state.calls += 1
      return refreshImpl ? refreshImpl() : { branch: 'main', files: [], sig: 's' }
    }
    const scopedTimeout = (fn, ms) => {
      state.timers += 1
      state.delays.push(ms)
      state.next = fn
      return () => {}
    }
    const run = new Function(
      'repo', 'base', 'busy', 'paneVisible', 'pollMs', 'refresh', 'document', 'scopedTimeout',
      'refreshedAt', 'SELF_REFRESH_MS', 'statusSig', 'console', 'useEffect', 'lastRead',
      `${poll}\n;return null`)
    let captured = null
    run('C:/w/repo', 'C:/w', '', paneVisible, 5000, refresh,
      { visibilityState: 'visible' }, scopedTimeout, { current: 0 }, 1500, (st) => st.sig,
      { warn() {} }, (cb, depsArr) => { captured = { cb, deps: depsArr } }, { current: 0 })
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
  // 失败不退避曾把每次失败都重置回 pollMs：读不出来的仓库（或已删目录）变成固定 2s 的
  // spawn 循环。失败与「无变化」一样指数退避，上限 12x。
  {
    const failing = pollRun(true, () => null)
    await sleep(10)
    for (let i = 0; i < 5; i++) await failing.state.next()
    const d = failing.state.delays
    check('a failing poll backs off instead of resetting to pollMs',
      d.length >= 5 && d[1] > d[0] && d[2] > d[1] && d[d.length - 1] === 60000,
      `delays=${JSON.stringify(d.slice(0, 6))}`)
  }
  {
    const steady = pollRun(true, () => ({ branch: 'main', files: [], sig: 'same' }))
    await sleep(10)
    for (let i = 0; i < 5; i++) await steady.state.next()
    const d = steady.state.delays
    check('an unchanged poll still backs off to the 12x cap',
      d.length >= 5 && d[1] === 10000 && d[d.length - 1] === 60000,
      `delays=${JSON.stringify(d.slice(0, 6))}`)
  }
  {
    // A superseded answer (undefined) is not a failure: the cadence must stay put.
    const superseded = pollRun(true, () => undefined)
    await sleep(10)
    for (let i = 0; i < 4; i++) await superseded.state.next()
    const d = superseded.state.delays
    check('a superseded poll answer keeps the cadence (no failure backoff)',
      d.length >= 4 && d.every((ms) => ms === 5000), `delays=${JSON.stringify(d.slice(0, 6))}`)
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
  const selectSrc = sliceDecl('  const selectRepo = useCallback((path) => {', '\n  }, [])\n')
  const refreshSrc = sliceDecl('  const refresh = useCallback(async (target, at, resetPicked = false, token = null, preloaded = null) => {', '\n  }, [])\n')
  const scanSrc = sliceDecl('  const scan = useCallback(async (root, fresh = false) => {', '\n  }, [prefs.scanDepth, refresh, probeRows, selectRepo])\n')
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
      projectsSeq: { current: 0 }, refreshSeq: { current: 0 }, repoRef: { current: '' },
      ownerSeq: { current: 0 } }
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
      'refreshSeq', 'repoRef', 'ownerSeq', 'probeRows', 'setScanning', 'lastRead', 'firstStatus',
      'selectionSeq', 'diffSeq', 'setDiff', 'setDiscardRequest', 'setMessage',
      `${selectSrc}\n${refreshSrc}\n${scanSrc}\n${projectsSrc}\nreturn { refresh, scan, loadProjects }`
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
      (fn) => fn, { warn() {} },
      refs.refreshSeq, refs.repoRef, refs.ownerSeq, () => {}, (on) => { S.busy = on ? 'scan' : '' },
      { current: 0 }, { current: true }, { current: 0 }, { current: 0 }, setter('diff'), setter('discard'), setter('message')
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
    p.refs.repoRef.current = '/w/a'
    p.refs.scanSeq.current = 1
    const stale = p.refresh('/w/a', '/w/a', true, 1)
    p.refs.scanSeq.current = 2
    const res = await stale
    check('a refresh superseded while its /status was in flight writes no status',
      res === undefined && p.S.status === null && p.S.statusError === '',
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

  // 无 token 的 refresh（轮询/事件/仓库行/操作后）也必须守所有权：旧仓库的 /status 晚到
  // 不能盖掉切过去的新仓库状态；仓库都切走了，没有新 refresh 时旧答案同样不得落盘。
  {
    const p = build()
    p.refs.repoRef.current = '/w/a'
    const stale = p.refresh('/w/a', '/w/a', false)
    p.refs.repoRef.current = '/w/b'
    await p.refresh('/w/b', '/w/b', false)
    await stale
    check('a tokenless refresh for the previous repo writes nothing after a switch',
      p.S.status && p.S.status.path === '/w/b', `status.path=${p.S.status && p.S.status.path}`)
  }
  {
    const p = build()
    p.refs.repoRef.current = '/w/a'
    const orphan = p.refresh('/w/a', '/w/a', false)
    p.refs.repoRef.current = '/w/b'
    const res = await orphan
    check('a tokenless refresh for a repo the pane left discards its answer',
      res === undefined && p.S.status === null, `res=${JSON.stringify(res)} status=${JSON.stringify(p.S.status)}`)
  }
  // 打开项目菜单的无参读取只刷新列表，不得顶掉在途的 owner 读取（否则当前项目标签丢失）。
  {
    const p = build()
    const ownerRead = p.loadProjects('/w/a')
    await p.loadProjects()
    const owner = await ownerRead
    check('a menu-open project list read does not cancel an in-flight owner read',
      owner === undefined && p.S.projectOwner === 'id:/w/a' && p.S.projects.length === 1,
      `owner=${p.S.projectOwner} projects=${p.S.projects.length}`)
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
  const api = new Function('atom', `${block}\nreturn { buildCss, bubbleFill, prefs, readPrefsFrom, savePrefs, PREF_DEFAULTS, normalizeColor, $prefs, stampNewest, stampGroup, groupBatchEffect, carriesGroup, contentRootsOf, addedNewestIn, setStore: s => { store = s } }`)(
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
    .filter(line => line.trim().endsWith('{') && !line.trim().startsWith('@'))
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
  const batchBlock = extract(source, ['function groupBatchEffect(records) {', '// ── settings page'])
  check(
    'mutation batches never query removed subtrees, and added groups take the incremental newest path',
    Boolean(batchBlock) &&
      !stripped.includes('stripStampsIn') &&
      /for \(const node of record\.removedNodes \|\| \[\]\) \{\s*if \(node && node\.nodeType === 1\) \{\s*touched = true/.test(batchBlock) &&
      stripped.includes('const candidate = addedNewestIn(root, records)') &&
      stripped.includes('restamp(root, true, candidate || undefined)') &&
      stripped.includes('restamp(root, false, previous)') &&
      /if \(hasEntryAnimation\(p\)\) \{\s*startStamping\(\)\s*\} else \{\s*stopStamping\(\)/.test(stripped)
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
    reattached.attrs.delete('data-bubble-layout-newest')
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

    const removedTrap = {
      nodeType: 1,
      getAttribute: () => {
        throw new Error('removed subtree was queried')
      },
      querySelector: () => {
        throw new Error('removed subtree was queried')
      },
      querySelectorAll: () => {
        throw new Error('removed subtree was queried')
      }
    }
    const detachedRemoval = api.groupBatchEffect([{ addedNodes: [], removedNodes: [removedTrap] }])
    check(
      'a removed element marks a batch touched without ever querying the detached subtree',
      detachedRemoval.touched && !detachedRemoval.added
    )

    const cachedOldest = makeGroup()
    const cachedNewest = makeGroup()
    const addedCandidate = makeGroup()
    const fakeRoot = {
      contains: node => node === cachedOldest || node === cachedNewest || node === addedCandidate,
      querySelectorAll: selector => (selector === "[data-slot='aui_message-group']" ? [cachedOldest, cachedNewest] : [])
    }
    const addedRecord = [{ target: { nodeType: 1, closest: () => fakeRoot }, addedNodes: [addedCandidate], removedNodes: [] }]
    const roots = [...api.contentRootsOf(addedRecord)]
    check(
      'an added group resolves to the newest candidate directly (root scan only when no candidate)',
      roots.length === 1 && roots[0] === fakeRoot && api.addedNewestIn(fakeRoot, addedRecord) === addedCandidate
    )
    const addedTrap = {
      nodeType: 1,
      matches: () => true,
      getAttribute: () => null,
      childElementCount: 0,
      querySelector: () => null
    }
    check(
      'a node carrying the group slot is touched by carriesGroup, a leaf without it is not',
      api.carriesGroup(addedTrap) === false && api.carriesGroup(makeGroup()) === true
    )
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
    'prefers-reduced-motion turns the entry animation off (the bubble appears in place)',
    /@media \(prefers-reduced-motion: reduce\) \{\s*:root\[data-shell='portal'\] \[data-slot='aui_thread-content'\] \[data-slot='aui_message-group'\]\[data-bubble-layout-newest\] \[data-slot='aui_turn-pair'\]:not\(\[data-hud-shell\] \*\) \.composer-human-message:not\(\[data-slot='aui_edit-composer-root'\] \*\) \{ animation: none; \}\s*\}/.test(
      css
    )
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

  // ── observer lifecycle (E9) + mutation hot path (E7) ─────────────────────
  // Drive the real register() against a tiny DOM: enterMs = 0 creates no
  // observer and writes no stamp; enabling re-observes and snaps; disabling
  // disconnects and clears; a 600-group transcript adds one group without a
  // root querySelectorAll; removing a group never queries its detached node.
  {
    const strippedPlugin = source
      .replace(/^import[\s\S]*?from\s+'[^']+'\r?\n/gm, '')
      .replace('export default {', 'const plugin = {')
    const matchesFake = (node, selector) =>
      selector.split(',').some(raw => {
        const sel = raw.trim()

        if (!sel) {
          return false
        }

        if (sel.startsWith('[') && sel.endsWith(']')) {
          const inner = sel.slice(1, -1)
          const eq = inner.indexOf('=')

          if (eq === -1) {
            return node.hasAttribute(inner.trim())
          }

          const name = inner.slice(0, eq).trim()
          const value = inner
            .slice(eq + 1)
            .trim()
            .replace(/^['"]|['"]$/g, '')

          return node.getAttribute(name) === value
        }

        if (sel.startsWith('.')) {
          return false
        }

        return node.tagName.toLowerCase() === sel.toLowerCase()
      })
    const makeFakeEl = (tag, attrs = {}, text = '') => {
      const attrMap = new Map(Object.entries(attrs))
      const el = {
        nodeType: 1,
        tagName: tag,
        children: [],
        parentNode: null,
        parentElement: null,
        textContent: text,
        get childElementCount() {
          return this.children.length
        },
        getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
        setAttribute: (name, value) => {
          attrMap.set(name, String(value))
        },
        hasAttribute: name => attrMap.has(name),
        removeAttribute: name => {
          attrMap.delete(name)
        },
        matches: selector => matchesFake(el, selector),
        closest(selector) {
          let node = this

          while (node) {
            if (node.nodeType === 1 && matchesFake(node, selector)) {
              return node
            }

            node = node.parentNode
          }

          return null
        },
        appendChild(child) {
          child.parentNode = this
          child.parentElement = this
          this.children.push(child)
          return child
        },
        removeChild(child) {
          const at = this.children.indexOf(child)

          if (at !== -1) {
            this.children.splice(at, 1)
          }

          child.parentNode = null
          child.parentElement = null
          return child
        },
        contains(node) {
          let current = node

          while (current) {
            if (current === this) {
              return true
            }

            current = current.parentNode
          }

          return false
        },
        querySelector(selector) {
          for (const child of this.children) {
            if (child.nodeType === 1) {
              if (matchesFake(child, selector)) {
                return child
              }

              const inner = child.querySelector(selector)

              if (inner) {
                return inner
              }
            }
          }

          return null
        },
        querySelectorAll(selector) {
          const found = []

          for (const child of this.children) {
            if (child.nodeType === 1) {
              if (matchesFake(child, selector)) {
                found.push(child)
              }

              found.push(...child.querySelectorAll(selector))
            }
          }

          return found
        },
        compareDocumentPosition(other) {
          const a = this.parentNode ? this.parentNode.children.indexOf(this) : -1
          const b = other && other.parentNode === this.parentNode ? other.parentNode.children.indexOf(other) : -1

          return b > a ? 4 : 0
        },
        remove() {
          if (this.parentNode) {
            this.parentNode.removeChild(this)
          }
        }
      }

      return el
    }
    const body = makeFakeEl('body')
    const root = makeFakeEl('div', { 'data-slot': 'aui_thread-content' })
    body.appendChild(root)
    const group = id => makeFakeEl('div', { 'data-slot': 'aui_message-group', 'data-test-id': id })
    const g1 = group('g1')
    const g2 = group('g2')
    root.appendChild(g1)
    root.appendChild(g2)
    const rootQsa = { count: 0 }
    const originalRootQsa = root.querySelectorAll.bind(root)
    root.querySelectorAll = selector => {
      if (selector === "[data-slot='aui_message-group']") {
        rootQsa.count += 1
      }

      return originalRootQsa(selector)
    }
    const styleEl = { id: '', textContent: '', remove() {} }
    const document = {
      body,
      documentElement: body,
      head: { appendChild: el => { styleEl.id = el.id; styleEl.textContent = el.textContent } },
      getElementById: () => null,
      createElement: () => styleEl,
      querySelectorAll: selector => {
        if (selector === '[data-bubble-layout-newest]') {
          const list = []
          const walk = node => {
            for (const child of node.children) {
              if (child.nodeType === 1) {
                if (child.hasAttribute('data-bubble-layout-newest')) {
                  list.push(child)
                }

                walk(child)
              }
            }
          }
          walk(body)
          return list
        }

        if (selector === "[data-slot='aui_thread-content']") {
          return [root]
        }

        return []
      }
    }
    let observerCallback = null
    const observerStats = { created: 0, observed: 0, disconnected: 0 }
    class FakeMutationObserver {
      constructor(callback) {
        observerCallback = callback
        observerStats.created += 1
        this.observing = false
      }
      observe() {
        observerStats.observed += 1
        this.observing = true
      }
      disconnect() {
        if (this.observing) {
          this.observing = false
          observerStats.disconnected += 1
        }
      }
    }
    const storageData = { prefs: { enterMs: 0 } }
    const disposers = []
    const atomWithListeners = initial => {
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
    const dyn = new Function(
      'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Input', 'Select', 'SelectContent', 'SelectItem',
      'SelectTrigger', 'SelectValue', 'host', 'usePluginI18n', 'useValue', 'document', 'MutationObserver',
      `${strippedPlugin}\nreturn { plugin, savePrefs }`
    )(
      atomWithListeners, v => [v, () => {}], () => null, () => null, () => null, () => null, () => null, () => null, () => null,
      () => null, () => null, { notify() {} }, () => key => key, v => v, document, FakeMutationObserver
    )
    dyn.plugin.register({
      storage: {
        get: (key, fallback) => (key in storageData ? storageData[key] : fallback),
        set: (key, value) => { storageData[key] = value }
      },
      i18n: { register: () => () => {} },
      onDispose: fn => disposers.push(fn)
    })
    check(
      'enterMs 0 registers without an observer and stamps nothing',
      observerStats.created === 0 &&
        observerStats.observed === 0 &&
        !g2.hasAttribute('data-bubble-layout-newest') &&
        !g1.hasAttribute('data-bubble-layout-newest')
    )
    dyn.savePrefs({ enterMs: 260 })
    check(
      're-enabling the entry animation observes without stamping the already-visible newest bubble',
      observerStats.created === 1 &&
        observerStats.observed === 1 &&
        !g2.hasAttribute('data-bubble-layout-newest') &&
        !g1.hasAttribute('data-bubble-layout-newest')
    )
    dyn.savePrefs({ enterMs: 0 })
    check(
      'turning the animation off disconnects the observer and clears every stamp',
      observerStats.disconnected === 1 &&
        !g1.hasAttribute('data-bubble-layout-newest') &&
        !g2.hasAttribute('data-bubble-layout-newest')
    )
    dyn.savePrefs({ enterMs: 260 })
    check(
      'turning it back on observes again without replaying the animation on the current newest',
      observerStats.observed === 2 && !g2.hasAttribute('data-bubble-layout-newest')
    )

    let lastOlder = null

    for (let i = 3; i <= 600; i += 1) {
      lastOlder = group(`g${i}`)
      root.appendChild(lastOlder)
    }

    const g600b = group('g600b')
    root.appendChild(g600b)
    rootQsa.count = 0
    observerCallback([{ target: root, addedNodes: [g600b], removedNodes: [] }])
    check(
      'adding one group stamps it without a full root querySelectorAll (600 groups)',
      rootQsa.count === 0 &&
        g600b.hasAttribute('data-bubble-layout-newest') &&
        !g2.hasAttribute('data-bubble-layout-newest')
    )

    const removalTrap = {
      nodeType: 1,
      getAttribute: () => {
        throw new Error('detached subtree was queried')
      },
      querySelector: () => {
        throw new Error('detached subtree was queried')
      },
      querySelectorAll: () => {
        throw new Error('detached subtree was queried')
      }
    }
    let trapThrew = false

    try {
      observerCallback([{ target: root, addedNodes: [], removedNodes: [removalTrap] }])
    } catch {
      trapThrew = true
    }

    check(
      'removing an element never queries the detached removed node and keeps the tracked newest',
      !trapThrew && g600b.hasAttribute('data-bubble-layout-newest')
    )

    root.removeChild(g600b)
    observerCallback([{ target: root, addedNodes: [], removedNodes: [g600b] }])
    check(
      'removing the stamped newest drops its stamp without replaying the animation on the older row',
      !g600b.hasAttribute('data-bubble-layout-newest') && !lastOlder.hasAttribute('data-bubble-layout-newest')
    )

    const rootRemovedTrap = {
      nodeType: 1,
      matches: () => true,
      getAttribute: () => null,
      querySelector: () => {
        throw new Error('detached root was queried')
      },
      querySelectorAll: () => {
        throw new Error('detached root was queried')
      }
    }
    let rootTrapThrew = false

    try {
      observerCallback([{ target: body, addedNodes: [], removedNodes: [rootRemovedTrap] }])
    } catch {
      rootTrapThrew = true
    }

    check('detaching a whole transcript root walks no removed subtree', !rootTrapThrew)

    const detachedRoot = makeFakeEl('div', { 'data-slot': 'aui_thread-content' })
    detachedRoot.isConnected = false
    const detachedTarget = makeFakeEl('div')
    detachedRoot.appendChild(detachedTarget)
    detachedRoot.querySelectorAll = () => {
      throw new Error('detached root was queried')
    }
    let detachedBatchThrew = false

    try {
      observerCallback([{ target: detachedTarget, addedNodes: [], removedNodes: [{ nodeType: 1 }] }])
    } catch {
      detachedBatchThrew = true
    }

    check('a root detached within the same batch is never scanned', !detachedBatchThrew)

    const root2 = makeFakeEl('div', { 'data-slot': 'aui_thread-content' })
    const h1 = group('h1')
    const h2 = group('h2')
    root2.appendChild(h1)
    root2.appendChild(h2)
    body.appendChild(root2)
    observerCallback([{ target: body, addedNodes: [root2], removedNodes: [rootRemovedTrap] }])
    check(
      'a swapped-in content root is stamped with its newest group',
      h2.hasAttribute('data-bubble-layout-newest') && !h1.hasAttribute('data-bubble-layout-newest')
    )

    // A chat switch draws the transcript in as a whole: no bubble entry stamp
    // while the switch marker is set; the next group after release stamps again.
    const quietSurface = makeFakeEl('div', { 'data-chat-surface': '', 'data-session-switching': '' })
    const quietRoot = makeFakeEl('div', { 'data-slot': 'aui_thread-content' })
    quietSurface.appendChild(quietRoot)
    body.appendChild(quietSurface)
    const q2 = group('q2')
    quietRoot.appendChild(q2)
    observerCallback([{ target: quietRoot, addedNodes: [q2], removedNodes: [] }])
    const quietWhileSwitching = !q2.hasAttribute('data-bubble-layout-newest')
    quietSurface.removeAttribute('data-session-switching')
    const q3 = group('q3')
    quietRoot.appendChild(q3)
    observerCallback([{ target: quietRoot, addedNodes: [q3], removedNodes: [] }])
    check(
      'a group added while the chat switch marker is set is not stamped, and the next one after release is',
      quietWhileSwitching && !q2.hasAttribute('data-bubble-layout-newest') && q3.hasAttribute('data-bubble-layout-newest')
    )
    disposers.forEach(fn => fn())
  }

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
    check(
      'the line fades in on mount and fades out while leaving, both off under reduced motion / paused window',
      all.includes('animation: bubble-process-line-in 140ms ease-out;') &&
        all.includes('@keyframes bubble-process-line-in { from { opacity: 0; translate: 0 4px; } }') &&
        all.includes('[data-bubble-process-line][data-bp-leaving]') &&
        all.includes('animation: bubble-process-line-out 120ms ease-in forwards;') &&
        /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-bubble-process-line\],\s*\[data-bubble-process-line\]\[data-bp-leaving\] \{\s*animation: none;\s*\}/.test(all) &&
        /:root\[data-renderer-animations-paused\] \[data-bubble-process-line\],\s*:root\[data-renderer-animations-paused\] \[data-bubble-process-line\]\[data-bp-leaving\],\s*:root\[data-renderer-animations-paused\] \[data-bubble-process-line\] \[data-bp-glyph="spin"\] \{\s*animation: none !important;/.test(all)
    )
  }

  // 2) The label stays neutral: no tool name, command or preview may reach
  //    the line (the removed describeTool mapping must not come back).
  const helpers = extract(source, ['const MESSAGES = {', 'const $activity'])
  const plainSource = stripJsComments(source)
  if (!helpers) {
    fail('could not extract the i18n helpers from bubble-process')
  } else {
    const make = document =>
      new Function(
        'document',
        `const I18N_NS = 'process'
${helpers}
return { MESSAGES, translate, label, setI18n: runtime => { i18nRef = runtime } }`
      )(document)
    const i18nApi = make()
    const requiredKeys = [
      'settings.intro',
      'settings.toolRows',
      'settings.coreRow',
      'settings.lineHeightPx',
      'settings.gapPx',
      'settings.settleMs',
      'settings.range',
      'button.save',
      'button.reset',
      'toast.saved',
      'line.working',
      'line.step',
      'line.stepTimer',
      'activity.writing',
      'activity.summarizing',
      'activity.waitingApproval',
      'activity.waitingReply',
      'activity.waitingConnection',
      'activity.waitingCredential',
      'activity.waitingPermission',
      'activity.waitingCode',
      'activity.waitingSignIn',
      'activity.waitingUnlock'
    ]
    const missingKeys = requiredKeys.filter(
      key => !hasCopy(i18nApi.MESSAGES.zh, key) || !hasCopy(i18nApi.MESSAGES.en, key)
    )
    check(
      'the process i18n bundle carries the same leaf key set in zh and en, and every key resolves in both',
      JSON.stringify(leafPaths(i18nApi.MESSAGES.zh).sort()) === JSON.stringify(leafPaths(i18nApi.MESSAGES.en).sort()) &&
        missingKeys.length === 0,
      missingKeys.join(', ')
    )
    check(
      'the built-in fallback copy is the neutral 处理中 string',
      i18nApi.label() === '处理中' &&
        i18nApi.translate('line.step', 3) === '第 3 步' &&
        i18nApi.translate('line.stepTimer', 4) === '本步 4s' &&
        i18nApi.translate('settings.range', 0, 64) === '允许范围 0–64，超出会被夹到边界'
    )
    const enFallback = make({
      documentElement: { getAttribute: name => (name === 'lang' ? 'en-US' : null) }
    })
    check(
      'with no plugin i18n runtime the fallback copy follows an English host document',
      enFallback.translate('line.working') === 'Working' && enFallback.translate('line.step', 2) === 'Step 2'
    )
    const zhHostFallback = make({
      documentElement: { getAttribute: name => (name === 'lang' ? 'zh-CN' : null) }
    })
    check('a zh host document keeps the zh fallback copy', zhHostFallback.translate('line.working') === '处理中')
    i18nApi.setI18n({
      t: (key, ...args) => {
        const value =
          ({
            'process.line.working': 'Working-i18n',
            'process.activity.writing': 'Writing-i18n',
            'process.line.step': n => `Step ${n}-i18n`
          })[key] ?? key

        return typeof value === 'function' ? value(...args) : value
      }
    })
    check(
      'the label and copy resolve through the plugin i18n runtime, not document.documentElement.lang',
      i18nApi.label() === 'Working-i18n' &&
        i18nApi.translate('activity.writing') === 'Writing-i18n' &&
        i18nApi.translate('line.step', 2) === 'Step 2-i18n'
    )
    i18nApi.setI18n(null)
    check(
      'the module merges its messages into the veneer bundle and no longer reads the html lang',
      source.includes('messages: MESSAGES') &&
        source.includes('usePluginI18n(VENEER_ID)') &&
        !source.includes('documentElement.lang') &&
        !source.includes('isChinese') &&
        !source.includes('navigator.language')
    )
    check(
      'gateway states use generic wait labels, never tool detail',
      plainSource.includes("onLive('message.delta', () => setActivity(translate('activity.writing')))") &&
        plainSource.includes("setActivity(translate('activity.summarizing'))") &&
        plainSource.includes("onWaiting('approval.request', 'activity.waitingApproval')")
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
    const makeToggle = expanded => {
      const attrs = { 'aria-expanded': String(expanded) }
      let clicks = 0

      return {
        attrs,
        get clicks() {
          return clicks
        },
        hasAttribute: name => name in attrs,
        getAttribute: name => (name in attrs ? attrs[name] : null),
        setAttribute: (name, value) => {
          attrs[name] = String(value)
        },
        removeAttribute: name => {
          delete attrs[name]
        },
        click: () => {
          clicks += 1
        }
      }
    }
    const makeDoc = toggles => ({
      querySelectorAll: selector => {
        if (selector === '[data-bp-fold-closed]') {
          return toggles.filter(toggle => toggle.hasAttribute('data-bp-fold-closed'))
        }

        if (selector === '[data-bp-fold-closed]:not([aria-expanded="true"])') {
          return toggles.filter(
            toggle => toggle.hasAttribute('data-bp-fold-closed') && toggle.getAttribute('aria-expanded') !== 'true'
          )
        }

        if (selector.includes('aria-expanded="true"')) {
          return toggles.filter(toggle => toggle.getAttribute('aria-expanded') === 'true')
        }

        return []
      }
    })
    const makeFoldApi = toggles => {
      const document = makeDoc(toggles)

      return new Function(
        'document',
        `${foldBlock}\nreturn { collapseOpenWorkFolds, blockWorkFoldToggle, clearFoldClosedMarks }`
      )(document)
    }

    {
      const openToggle = makeToggle(true)
      const api = makeFoldApi([openToggle])
      api.collapseOpenWorkFolds()
      api.collapseOpenWorkFolds()
      check(
        'an open settled fold is clicked shut once',
        openToggle.clicks === 1 && openToggle.attrs['data-bp-fold-closed'] === ''
      )
    }
    {
      // D4: a mark left on a fold React already reports closed is stale; clearing
      // it lets a later open fold be folded again instead of staying stuck open.
      const closed = makeToggle(false)
      closed.setAttribute('data-bp-fold-closed', '')
      const api = makeFoldApi([closed])
      api.collapseOpenWorkFolds()
      check('a stale fold mark on a closed toggle is cleared', !closed.attrs['data-bp-fold-closed'] && closed.clicks === 0)

      const reopened = makeToggle(true)
      reopened.setAttribute('data-bp-fold-closed', '')
      const apiGuard = makeFoldApi([reopened])
      apiGuard.collapseOpenWorkFolds()
      const skippedWhileExpanded = reopened.clicks === 0 && reopened.attrs['data-bp-fold-closed'] === ''
      reopened.attrs['aria-expanded'] = 'false'
      apiGuard.collapseOpenWorkFolds()
      const clearedAfterClose = !reopened.attrs['data-bp-fold-closed']
      reopened.attrs['aria-expanded'] = 'true'
      apiGuard.collapseOpenWorkFolds()
      check(
        'a reopened fold with an old mark is clicked shut once the stale mark clears',
        skippedWhileExpanded && clearedAfterClose && reopened.clicks === 1 && reopened.attrs['data-bp-fold-closed'] === ''
      )
    }
    {
      const stampedOpen = makeToggle(true)
      stampedOpen.setAttribute('data-bp-fold-closed', '')
      const stampedClosed = makeToggle(false)
      stampedClosed.setAttribute('data-bp-fold-closed', '')
      const api = makeFoldApi([stampedOpen, stampedClosed])
      api.clearFoldClosedMarks()
      check(
        'teardown clears every transient fold mark from the document',
        !stampedOpen.attrs['data-bp-fold-closed'] && !stampedClosed.attrs['data-bp-fold-closed']
      )
    }
    {
      // Re-enabling the module starts from clean marks: an expanded fold that
      // still carried a mark from the previous instance is folded shut.
      const staleOpen = makeToggle(true)
      staleOpen.setAttribute('data-bp-fold-closed', '')
      const api = makeFoldApi([staleOpen])
      api.clearFoldClosedMarks()
      api.collapseOpenWorkFolds()
      check(
        'a fresh registration clears old marks and folds a still-open fold',
        staleOpen.clicks === 1 && staleOpen.attrs['data-bp-fold-closed'] === ''
      )
    }
    const disposeAt = source.indexOf('ctx.onDispose(() => {')
    const disposeEnd = disposeAt === -1 ? -1 : source.indexOf('\n    }\n', disposeAt)
    const disposeBlock =
      disposeAt !== -1 && disposeEnd > disposeAt ? source.slice(disposeAt, disposeEnd) : ''
    check(
      'onDispose handler clears leftover fold marks',
      disposeBlock.includes('disposed = true') && disposeBlock.includes('clearFoldClosedMarks()')
    )
    const registerAt = source.indexOf('register(ctx) {')
    const registerSource = registerAt === -1 ? '' : source.slice(registerAt)
    check(
      'a fresh register clears leftover fold marks before folding open work rows',
      /clearFoldClosedMarks\(\)\s*\n\s*collapseOpenWorkFolds\(\)/.test(registerSource) &&
        (registerSource.match(/clearFoldClosedMarks\(\)/g) || []).length === 2
    )

    const api = makeFoldApi([])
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
    // Fake DOM chain the group-walk livePairIn reads: a content root whose
    // direct children are the message groups, each holding one turn pair.
    const makeContent = pairs => {
      const groups = pairs.map(pair => {
        const group = {
          nodeType: 1,
          previousElementSibling: null,
          getAttribute: name => (name === 'data-slot' ? 'aui_message-group' : null),
          querySelector: sel => (sel === '[data-slot="aui_turn-pair"]' ? pair : null)
        }

        pair.closest = sel => (sel === '[data-slot="aui_message-group"]' ? group : null)

        return group
      })

      groups.forEach((group, at) => {
        group.previousElementSibling = at > 0 ? groups[at - 1] : null
      })

      return {
        get lastElementChild() {
          return groups[groups.length - 1] || null
        }
      }
    }
    const thread = {
      pairs: [],
      queries: { pairAll: 0, content: 0 },
      querySelector(sel) {
        if (sel === '[data-slot="aui_thread-content"]') {
          this.queries.content += 1

          return makeContent(this.pairs)
        }

        return null
      },
      querySelectorAll(sel) {
        if (sel === '[data-slot="aui_turn-pair"]') {
          this.queries.pairAll += 1

          return this.pairs
        }

        return []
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
    check('an absent focused thread does not trigger a second document scan', api.resolveLive(null) === null)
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

    thread.queries.pairAll = 0
    thread.queries.content = 0
    thread.pairs = [running, midRun]
    api.resolveLive(thread)
    check(
      'the live-pair walk reads the content tail without a turn-pair querySelectorAll over the transcript',
      thread.queries.pairAll === 0 && thread.queries.content === 1,
      `pairAll=${thread.queries.pairAll} content=${thread.queries.content}`
    )
  }

  // E10b: the 1s tick keeps its chain armed in a hidden window but skips text writes.
  const tickBlock = extract(source, ['    const armTick = () => {', '    /** Step count for a non-focused running pane.'])
  if (!tickBlock) {
    fail('could not extract armTick from bubble-process')
  } else {
    const doc = { visibilityState: 'hidden' }
    const state = { timers: [], paints: 0, other: 0 }
    const api = new Function(
      'document', 'anyPaneLive', 'scheduleTimeout', 'paintText', 'paintOtherTimers', '$turn',
      `let tickArmed = false, disposed = false\n${tickBlock}\nreturn { armTick }`
    )(
      doc,
      () => true,
      (fn, ms) => {
        state.timers.push({ fn, ms })
        return () => {}
      },
      () => {
        state.paints += 1
      },
      () => {
        state.other += 1
      },
      { get: () => true }
    )
    api.armTick()
    check('the live tick arms a 1s timer', state.timers.length === 1 && state.timers[0].ms === 1000)
    state.timers.shift().fn()
    check(
      'a hidden window skips paintText/paintOtherTimers but re-arms the tick',
      state.paints === 0 && state.other === 0 && state.timers.length === 1
    )
    doc.visibilityState = 'visible'
    state.timers.shift().fn()
    check(
      'a visible window paints both timers again',
      state.paints === 1 && state.other === 1 && state.timers.length === 1
    )
  }

  // E6: unrelated body mutations are filtered; an idle paint early-returns
  // before scanning the transcript.
  const paintBlock = extract(source, ['    const paint = () => {', '    const isOwnLineTarget = target => {'])
  if (!paintBlock) {
    fail('could not extract paint from bubble-process')
  } else {
    const makePaint = ({ turn = false, line = null, paneMap = new Map() } = {}) => {
      const calls = { collapse: 0, focused: 0, resolve: 0, ensure: 0, text: 0, reset: 0, other: 0, arm: 0 }
      const state = { turn }
      const api = new Function(
        'document', 'disposed', 'collapseOpenWorkFolds', '$turn', 'paneStates', 'line',
        'focusedThread', 'dropPaneState', 'resolveLive', 'ensureLine', 'paintText', 'resetLine',
        'paintOtherPanes', 'anyPaneLive', 'armTick', 'scheduleTimeout', 'transcriptLists',
        `let lastFoldSweep = 0, repaintPending = false\n${paintBlock}\nreturn { paint, scheduleRepaint }`
      )(
        {}, false,
        () => {
          calls.collapse += 1
        },
        { get: () => state.turn },
        paneMap,
        line,
        () => {
          calls.focused += 1
          return { id: 'thread' }
        },
        () => {},
        () => {
          calls.resolve += 1
          return { anchor: {} }
        },
        () => {
          calls.ensure += 1
        },
        () => {
          calls.text += 1
        },
        () => {
          calls.reset += 1
        },
        () => {
          calls.other += 1
        },
        () => turn || paneMap.size > 0,
        () => {
          calls.arm += 1
        },
        () => () => {},
        () => ({ surfaces: [], threads: [] })
      )
      return { api, calls, state }
    }

    const idle = makePaint()
    idle.api.paint()
    check(
      'an idle paint skips the focused transcript work after the fold sweep, but still scans other panes',
      idle.calls.collapse === 1 &&
        idle.calls.focused === 0 &&
        idle.calls.resolve === 0 &&
        idle.calls.ensure === 0 &&
        idle.calls.reset === 0 &&
        idle.calls.other === 1 &&
        idle.calls.arm === 0
    )
    const running = makePaint({ turn: true })
    running.api.paint()
    check(
      'a running turn still resolves the live pair, mounts the line and arms the tick',
      running.calls.focused === 1 &&
        running.calls.resolve === 1 &&
        running.calls.ensure === 1 &&
        running.calls.text === 1 &&
        running.calls.other === 1 &&
        running.calls.arm === 1
    )
    check('a running turn skips the document-wide fold sweep', running.calls.collapse === 0, `collapse=${running.calls.collapse}`)

    // While live, the throttle restarts so the first idle paint after the turn
    // sweeps even when it lands inside the 1s window of an earlier sweep.
    const gated = makePaint({ turn: true })
    gated.api.paint()
    const sweptWhileLive = gated.calls.collapse
    gated.state.turn = false
    gated.api.paint()
    check(
      'the fold sweep waits for the turn to close, then the first idle paint sweeps it',
      sweptWhileLive === 0 && gated.calls.collapse === 1,
      `live=${sweptWhileLive} idle=${gated.calls.collapse}`
    )
  }

  // Regression: an idle focused chat (turn=false, empty paneStates, a line that
  // was reset by stopTurn) must still discover a non-focused visible pane that
  // is running and mount its own status line.
  const paintBlockForPanes = extract(source, ['    const paint = () => {', '    const isOwnLineTarget = target => {'])
  const paintOtherPanesBlock = extract(source, [
    '    const paintOtherPanes = (skipThread, lists) => {',
    '    /**\n     * The settled "Worked for Xs" line'
  ])
  if (!paintBlockForPanes || !paintOtherPanesBlock) {
    fail('could not extract paint/paintOtherPanes from bubble-process')
  } else {
    const anchor = {
      children: [],
      appendChild(el) {
        el.parentNode = this
        this.children.push(el)
      }
    }
    const runningThread = { id: 'other-pane', getClientRects: () => [{}] }
    const runningPair = { id: 'running-pair' }
    const paneMap = new Map()
    const calls = { focused: 0, resolve: 0, ensure: 0, text: 0, reset: 0, arm: 0, paneText: 0 }
    const api = new Function(
      'document', 'disposed', 'collapseOpenWorkFolds', '$turn', 'paneStates', 'line', 'lineMounted',
      'focusedThread', 'focusedSurface', 'host', 'dropPaneState', 'resolveLive', 'ensureLine', 'paintText', 'resetLine',
      'anyPaneLive', 'armTick', 'scheduleTimeout', 'prefs', 'THREAD_SLOT', 'isAttached',
      'livePairIn', 'pairIsBusy', 'pickAnchor', 'makeLine', 'paintPaneText', 'paneStep', 'transcriptLists',
      `let lastFoldSweep = 0, repaintPending = false
${paintOtherPanesBlock}
${paintBlockForPanes}
return { paint, paintOtherPanes }`
    )(
      { querySelectorAll: selector => (selector === '[data-slot="thread"]' ? [runningThread] : []) },
      false,
      () => {},
      { get: () => false },
      paneMap,
      { el: { parentNode: null } },
      false,
      () => {
        calls.focused += 1
        return null
      },
      () => null,
      { state: { focusedStoredSessionId: { get: () => null } } },
      () => {},
      () => {
        calls.resolve += 1
        return null
      },
      () => {
        calls.ensure += 1
      },
      () => {
        calls.text += 1
      },
      () => {
        calls.reset += 1
      },
      () => paneMap.size > 0,
      () => {
        calls.arm += 1
      },
      () => () => {},
      () => ({ settleMs: 3000 }),
      '[data-slot="thread"]',
      () => true,
      () => runningPair,
      () => true,
      () => anchor,
      () => ({ el: { parentNode: null }, label: {}, step: {}, stepTimer: {}, timer: {} }),
      () => {
        calls.paneText += 1
      },
      () => 0,
      () => ({ surfaces: [], threads: [runningThread] })
    )
    api.paint()
    const state = paneMap.get(runningThread)
    check(
      'idle focus still discovers a visible running pane and mounts its own line',
      state?.line?.el.parentNode === anchor &&
        anchor.children.includes(state.line.el) &&
        calls.paneText === 1 &&
        calls.focused === 0 &&
        calls.arm === 1,
      `panes=${paneMap.size}`
    )
  }

  // Regression gate: an idle paint must still discover a non-focused running
  // pane WITHOUT doing getClientRects / turn-pair queries on the focused
  // transcript. Drives the real paint + paintOtherPanes (no stub).
  const focusedSurfaceBlock =
    extract(source, [
      '    /** One document-wide pass per paint: every chat surface and every transcript thread. */',
      '    /** The visible thread that belongs to the focused chat. */'
    ]) || ''
  const paintBlockForGate = extract(source, ['    const paint = () => {', '    const isOwnLineTarget = target => {'])
  const paintOtherPanesBlockForGate = extract(source, [
    '    const paintOtherPanes = (skipThread, lists) => {',
    '    /**\n     * The settled "Worked for Xs" line'
  ])
  if (!paintBlockForGate || !paintOtherPanesBlockForGate) {
    fail('could not extract paint/paintOtherPanes from bubble-process')
  } else {
    const gateAnchor = {
      children: [],
      appendChild(el) {
        el.parentNode = this
        this.children.push(el)
      }
    }
    const queryLog = []
    const livePairCalls = []
    const makeThread = (name, pairs) => ({
      name,
      pairs,
      getAttribute: key => (key === 'data-slot' ? 'thread' : null),
      getClientRectsCalls: 0,
      turnPairQueries: 0,
      getClientRects() {
        this.getClientRectsCalls += 1
        return [{}]
      },
      querySelectorAll(selector) {
        if (selector === '[data-slot="aui_turn-pair"]') {
          this.turnPairQueries += 1
          return this.pairs
        }
        return []
      },
      querySelector() {
        return null
      }
    })
    const gateRunningThread = makeThread('other-pane', [{ id: 'running-pair' }])
    const gateFocusedThread = makeThread('focused-idle', [])
    const gateFocusedSurface = {
      getAttribute: name => (name === 'data-session-anchor' ? 'workspace' : null),
      hasAttribute: () => false,
      contains: node => node === gateFocusedThread
    }
    const gateOtherSurface = {
      getAttribute: name => (name === 'data-session-anchor' ? 'session-tile:other' : null),
      hasAttribute: name => name === 'data-chat-unfocused',
      contains: node => node === gateRunningThread
    }
    const gatePaneMap = new Map()
    const gateCalls = {
      focused: 0,
      resolve: 0,
      ensure: 0,
      text: 0,
      reset: 0,
      arm: 0,
      paneText: 0,
      makeLine: 0,
      pairBusy: []
    }
    const gateApi = new Function(
      'document', 'host', 'disposed', 'collapseOpenWorkFolds', '$turn', 'paneStates', 'line', 'lineMounted',
      'focusedThread', 'dropPaneState', 'resolveLive', 'ensureLine', 'paintText', 'resetLine',
      'anyPaneLive', 'armTick', 'scheduleTimeout', 'prefs', 'THREAD_SLOT', 'isAttached',
      'livePairIn', 'pairIsBusy', 'pickAnchor', 'makeLine', 'paintPaneText', 'paneStep',
      `let lastFoldSweep = 0, repaintPending = false
${focusedSurfaceBlock}
${paintOtherPanesBlockForGate}
${paintBlockForGate}
return { paint }`
    )(
      {
        querySelectorAll: selector => {
          queryLog.push(selector)

          if (selector === '[data-chat-surface], [data-slot="thread"]') {
            return [gateFocusedSurface, gateOtherSurface, gateFocusedThread, gateRunningThread]
          }

          if (selector === '[data-chat-surface]') {
            return [gateFocusedSurface, gateOtherSurface]
          }

          if (selector === '[data-slot="thread"]') {
            return [gateFocusedThread, gateRunningThread]
          }

          return []
        }
      },
      { state: { focusedStoredSessionId: { get: () => null } } },
      false,
      () => {},
      { get: () => false },
      gatePaneMap,
      { el: { parentNode: null } },
      false,
      () => {
        gateCalls.focused += 1
        return null
      },
      (thread, state) => {
        if (state.line?.el.parentNode) {
          state.line.el.parentNode = null
        }

        gatePaneMap.delete(thread)
      },
      () => {
        gateCalls.resolve += 1
        return null
      },
      () => {
        gateCalls.ensure += 1
      },
      () => {
        gateCalls.text += 1
      },
      () => {
        gateCalls.reset += 1
      },
      () => gatePaneMap.size > 0,
      () => {
        gateCalls.arm += 1
      },
      () => () => {},
      () => ({ settleMs: 3000 }),
      '[data-slot="thread"]',
      () => true,
      thread => {
        livePairCalls.push(thread)
        const pairs = thread.querySelectorAll('[data-slot="aui_turn-pair"]')
        return pairs[pairs.length - 1] || null
      },
      pair => {
        gateCalls.pairBusy.push(pair)
        return pair.id === 'running-pair'
      },
      () => gateAnchor,
      () => {
        gateCalls.makeLine += 1
        return { el: { parentNode: null }, label: {}, step: {}, stepTimer: {}, timer: {} }
      },
      () => {
        gateCalls.paneText += 1
      },
      () => 3
    )
    // The focused chat could carry a pane-state entry from when it was a non-focused
    // running panel a moment ago (it just got focused, idle). The skip must DROP that
    // state (not just continue) or its line/tick outlives the focus switch.
    const staleFocused = {
      pair: null,
      line: { el: { parentNode: gateAnchor } },
      step: 2,
      startedAt: 1,
      lastSeenAt: 1,
      sweepArmed: false
    }
    gatePaneMap.set(gateFocusedThread, staleFocused)
    gateApi.paint()
    const gateState = gatePaneMap.get(gateRunningThread)
    check(
      'idle paint mounts a running non-focused pane line without getClientRects/livePairIn on the focused transcript',
      gateState?.line?.el.parentNode === gateAnchor &&
        gateAnchor.children.includes(gateState.line.el) &&
        gateState.step === 3 &&
        gateCalls.paneText === 1 &&
        gateCalls.makeLine === 1 &&
        gateCalls.focused === 0 &&
        !gatePaneMap.has(gateFocusedThread) &&
        staleFocused.line.el.parentNode === null &&
        gateFocusedThread.getClientRectsCalls === 0 &&
        gateFocusedThread.turnPairQueries === 0 &&
        !livePairCalls.includes(gateFocusedThread) &&
        gateRunningThread.getClientRectsCalls === 1 &&
        gateRunningThread.turnPairQueries === 1 &&
        livePairCalls.includes(gateRunningThread) &&
        queryLog.filter(sel => sel === '[data-chat-surface], [data-slot="thread"]').length === 1 &&
        !queryLog.includes('[data-chat-surface]') &&
        !queryLog.includes('[data-slot="thread"]'),
      `focusedRects=${gateFocusedThread.getClientRectsCalls} focusedPairs=${gateFocusedThread.turnPairQueries} panes=${gatePaneMap.size} stale=${gatePaneMap.has(gateFocusedThread)} queries=${[...new Set(queryLog)].join('|')}`
    )
  }

  const chatHelperBlock = extract(source, ['    const CHAT_MUTATION_SELECTOR =', '    const paneStates = new Map()'])
  if (!chatHelperBlock) {
    fail('could not extract the chat mutation filter from bubble-process')
  } else {
    const chatApi = new Function(
      `${chatHelperBlock}\nreturn { isChatMutationBatch, addsAnchor, structuresChanged }`
    )()
    const panelQueries = []
    const panelRoot = {
      nodeType: 1,
      childElementCount: 200,
      matches: () => false,
      getAttribute: () => null,
      querySelector: selector => {
        panelQueries.push(selector)
        return null
      },
      querySelectorAll: selector => {
        panelQueries.push(selector)
        return []
      }
    }
    const panelRecord = {
      target: { nodeType: 1, closest: () => null },
      addedNodes: [panelRoot],
      removedNodes: []
    }
    check(
      'an unrelated 200-node panel insertion is not classified as a chat mutation',
      chatApi.isChatMutationBatch([panelRecord]) === false && panelQueries.length === 1,
      `queries=${panelQueries.length}`
    )
    let detachedWalked = false
    const detachedRoot = {
      nodeType: 1,
      matches: selector => selector.includes('[data-chat-surface]'),
      getAttribute: () => null,
      querySelector: () => {
        detachedWalked = true
        return null
      },
      querySelectorAll: () => {
        detachedWalked = true
        return []
      }
    }
    check(
      'a removed chat root matches at the root without walking detached children',
      chatApi.isChatMutationBatch([
        { target: { nodeType: 1, closest: () => null }, addedNodes: [], removedNodes: [detachedRoot] }
      ]) === true && detachedWalked === false
    )
  }

  // Regression: resetLine() leaves the reusable `line` object populated, but
  // intentionally unmounted; only a line that is expected to be mounted but
  // lost its document ancestor needs the detached repair.
  const resetLineBlock = extract(source, [
    '    /** Cancel a fade-out still in flight',
    '    /** The visible thread that belongs to the focused chat. */'
  ])
  const leaveAttr = /const LEAVING_ATTR = '([^']+)'/.exec(source)?.[1] || 'data-bp-leaving'
  const leaveMs = Number((/const LINE_LEAVE_MS = (\d+)/.exec(source) || [])[1] || 120)
  const ensureLineBlock = extract(source, [
    '    const ensureLine = anchor => {',
    "    /** Whether the node is still in the document's own tree. */"
  ])
  const isAttachedBlock = extract(source, [
    '    const isAttached = node => {',
    '    const CHAT_MUTATION_SELECTOR ='
  ])
  const anyDetachedBlock = extract(source, [
    '    const anyLineDetached = () => {',
    '    // The transcript mutating is the only thing that can move the anchor or'
  ])
  const makeLineHarness = ({ paneMap = new Map() } = {}) => {
    if (!resetLineBlock || !ensureLineBlock || !isAttachedBlock || !anyDetachedBlock) {
      return null
    }
    const box = { line: null, timers: [], cancels: 0 }
    const api = new Function(
      'document', 'makeLine', 'paneStates', 'lineBox', 'disposed', 'LEAVING_ATTR', 'LINE_LEAVE_MS', 'scheduleTimeout', 'host',
      `${resetLineBlock}
${ensureLineBlock}
${isAttachedBlock}
${anyDetachedBlock}
let line = lineBox.line
let lineMounted = false
let leaveTimer = null
return {
  resetLine,
  ensureLine,
  clearLeaving,
  anyLineDetached,
  line: () => line,
  mounted: () => lineMounted,
  timers: lineBox.timers,
  cancels: () => lineBox.cancels
}`
    )(
      {},
      () => ({
        el: {
          isConnected: false,
          parentNode: null,
          attrs: new Set(),
          hasAttribute(name) { return this.attrs.has(name) },
          setAttribute(name) { this.attrs.add(name) },
          removeAttribute(name) { this.attrs.delete(name) }
        }
      }),
      paneMap,
      box,
      false,
      leaveAttr,
      leaveMs,
      (fn, ms) => {
        box.timers.push({ fn, ms })
        return () => { box.cancels += 1 }
      },
      { state: {} }
    )
    return api
  }
  const lineHarness = makeLineHarness()
  if (!lineHarness) {
    fail('could not extract line mount/detach helpers from bubble-process')
  } else {
    const anchor = {
      appendChild(el) {
        el.parentNode = this
        el.isConnected = true
      },
      removeChild(el) {
        el.parentNode = null
        el.isConnected = false
      }
    }
    lineHarness.ensureLine(anchor)
    const held = lineHarness.line()
    const attachedLine = lineHarness.mounted() === true && lineHarness.anyLineDetached() === false
    held.el.isConnected = false
    held.el.parentNode = null
    const detachedAncestorLine = lineHarness.anyLineDetached() === true
    lineHarness.resetLine()
    check(
      'a mounted line reports detachment only when its ancestor is removed, not after resetLine',
      attachedLine && detachedAncestorLine && lineHarness.mounted() === false &&
        lineHarness.anyLineDetached() === false && lineHarness.line() === held
    )

    // resetLine() fades the line out in place before detaching it; a line that
    // is mounted again during the fade is kept (same node, no detach). The
    // timers are popped defensively so a regression logs FAIL instead of
    // throwing a TypeError that would abort the gate.
    lineHarness.ensureLine(anchor)
    lineHarness.resetLine()
    const fadingAttached =
      lineHarness.line().el.parentNode === anchor &&
      lineHarness.line().el.hasAttribute(leaveAttr) &&
      lineHarness.mounted() === false
    const fadeTimer = lineHarness.timers.pop()
    const fadeArmed = Boolean(fadeTimer) && fadeTimer.ms === leaveMs
    if (fadeTimer) {
      fadeTimer.fn()
    }
    const detachedAfterFade =
      lineHarness.line().el.parentNode === null && !lineHarness.line().el.hasAttribute(leaveAttr)
    check(
      'resetLine arms the exit fade timer, keeps the leaving line mounted, and detaches it when the timer fires',
      fadingAttached && fadeArmed && detachedAfterFade,
      `armed=${fadeArmed} ms=${fadeTimer && fadeTimer.ms} attached=${lineHarness.line().el.parentNode === anchor}`
    )

    lineHarness.ensureLine(anchor)
    lineHarness.resetLine()
    lineHarness.ensureLine(anchor)
    const keptWhileRestarting =
      lineHarness.line().el.parentNode === anchor &&
      !lineHarness.line().el.hasAttribute(leaveAttr) &&
      lineHarness.mounted() === true &&
      lineHarness.cancels() === 1
    const cancelledTimer = lineHarness.timers.pop()
    if (cancelledTimer) {
      cancelledTimer.fn()
    }
    check(
      'ensureLine cancels a fade in flight and keeps the same line mounted',
      keptWhileRestarting && lineHarness.line().el.parentNode === anchor && lineHarness.mounted() === true,
      `cancels=${lineHarness.cancels()} mounted=${lineHarness.mounted()}`
    )
  }

  const observerBlock = extract(source, ['    const onMutations =', '    if (observer && typeof observer.observe'])
  if (!chatHelperBlock || !observerBlock) {
    fail('could not extract the bubble-process observer')
  } else {
    const buildObserver = ({
      turn = false,
      line = null,
      own = null,
      detached = false,
      anyLineDetached: anyDetached = null
    } = {}) => {
      const calls = { paint: 0, schedule: 0, docQueries: 0 }
      const observers = []
      class FakeMutationObserver {
        constructor(cb) {
          observers.push(cb)
        }
      }
      const document = {
        querySelectorAll: () => {
          calls.docQueries += 1
          return []
        }
      }
      const api = new Function(
        'document', 'MutationObserver', 'disposed', 'isOwnLineTarget', 'anyLineDetached', 'paint',
        'scheduleRepaint', 'paneStates', '$turn', 'line', 'ctx',
        `${chatHelperBlock}\n${observerBlock}\nreturn { observer }`
      )(
        document,
        FakeMutationObserver,
        false,
        target => target === own,
        anyDetached || (() => detached),
        () => {
          calls.paint += 1
        },
        () => {
          calls.schedule += 1
        },
        new Map(),
        { get: () => turn },
        line,
        {}
      )
      return { api, calls, callback: observers[0] }
    }
    const idleObserver = buildObserver({ turn: false })
    idleObserver.callback([
      {
        target: { nodeType: 1, closest: () => null },
        addedNodes: [
          {
            nodeType: 1,
            childElementCount: 200,
            matches: () => false,
            getAttribute: () => null,
            querySelector: () => null,
            querySelectorAll: () => []
          }
        ],
        removedNodes: []
      }
    ])
    check(
      'an unrelated 200-node panel inserted into body triggers no transcript query or repaint',
      idleObserver.calls.paint === 0 && idleObserver.calls.schedule === 0 && idleObserver.calls.docQueries === 0
    )

    const activeObserver = buildObserver({ turn: true })
    const ownLine = { nodeType: 1, childElementCount: 4 }
    const ownObserver = buildObserver({ turn: true, own: ownLine })
    ownObserver.callback([{
      target: { nodeType: 1, closest: () => ({}) },
      addedNodes: [ownLine],
      removedNodes: []
    }])
    check('mounting the activity line does not schedule another transcript pass',
      ownObserver.calls.paint === 0 && ownObserver.calls.schedule === 0)
    const pairNode = {
      nodeType: 1,
      childElementCount: 0,
      matches: selector => selector.includes('aui_turn-pair'),
      getAttribute: () => null,
      querySelector: () => null
    }
    activeObserver.callback([
      {
        target: { nodeType: 1, closest: selector => (selector.includes('data-chat-surface') ? {} : null) },
        addedNodes: [pairNode],
        removedNodes: []
      }
    ])
    check('while a turn runs a newly mounted turn pair still paints immediately', activeObserver.calls.paint === 1)

    // A batch that removes an ANCESTOR wrapper holding [data-chat-surface] (the
    // route unmounting mid-turn) has its record.target outside any chat
    // selector, so the chat-mutation filter drops it. The detached repair must
    // still run on this microtask instead of being filtered away.
    const detachedObserver = buildObserver({ turn: true, detached: true })
    detachedObserver.callback([
      {
        target: { nodeType: 1, closest: () => null },
        addedNodes: [],
        removedNodes: [{ nodeType: 1, childElementCount: 0, matches: () => false, getAttribute: () => null }]
      }
    ])
    check(
      'removing an ancestor wrapper outside the chat surface still triggers the detached repair',
      detachedObserver.calls.paint === 1 && detachedObserver.calls.schedule === 0
    )

    // Regression: after the first turn ends, stopTurn()/resetLine() leaves the
    // reusable line object non-null. An unrelated mutation must still be
    // filtered without any paint or whole-document querySelectorAll scan.
    const idleResetObserver = (() => {
      if (!lineHarness) {
        return null
      }
      const resetAnchor = {
        appendChild(el) {
          el.parentNode = this
          el.isConnected = true
        },
        removeChild(el) {
          el.parentNode = null
          el.isConnected = false
        }
      }
      lineHarness.ensureLine(resetAnchor)
      lineHarness.resetLine()
      return buildObserver({
        turn: false,
        line: lineHarness.line(),
        anyLineDetached: lineHarness.anyLineDetached
      })
    })()
    let panelQuerySelectorAll = 0
    const resetPanelRoot = {
      nodeType: 1,
      childElementCount: 200,
      matches: () => false,
      getAttribute: () => null,
      querySelector: () => null,
      querySelectorAll: () => {
        panelQuerySelectorAll += 1
        return []
      }
    }
    idleResetObserver?.callback([
      {
        target: { nodeType: 1, closest: () => null },
        addedNodes: [resetPanelRoot],
        removedNodes: []
      }
    ])
    check(
      'after resetLine an unrelated panel mutation triggers no paint and no querySelectorAll',
      Boolean(idleResetObserver) &&
        idleResetObserver.calls.paint === 0 &&
        idleResetObserver.calls.schedule === 0 &&
        idleResetObserver.calls.docQueries === 0 &&
        panelQuerySelectorAll === 0 &&
        lineHarness.mounted() === false &&
        Boolean(lineHarness.line()),
      `paint=${idleResetObserver?.calls.paint} qsa=${panelQuerySelectorAll}`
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
    `${block}\nreturn { ID, STYLE_ID, CSS, buildCss }`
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
    'card own rule restored whenever core marks the outline visible',
    css.includes(
      ".portal-sidebar [data-slot='agent-heading'][data-outline-visible]:not(:has(.portal-agent-chat:focus-visible))"
    )
  )
  check(
    'restored rule uses the card token and the expanded card paints the brand outline',
    /outline-color:\s*var\(--portal-agent-card-rule\);/.test(css) &&
      /outline-color:\s*color-mix\(in srgb, var\(--portal-text-brand\) 60%, transparent\);/.test(css) &&
      (css.match(/outline-color:/g) || []).length === 2
  )
  check(
    'brand outline is scoped to the expanded card and yields to the focus-visible ring',
    /\[data-outline-visible\]:has\(\.portal-agent-collapse\[aria-expanded='true'\]\):not\(:has\(\.portal-agent-chat:focus-visible\)\) \{\s*outline-color:\s*color-mix\(in srgb, var\(--portal-text-brand\) 60%, transparent\);\s*\}/.test(
      css
    )
  )
  check(
    'restored card rule yields to the core keyboard focus-visible ring',
    /\.portal-sidebar \[data-slot='agent-heading'\]\[data-outline-visible\]:not\(:has\(\.portal-agent-chat:focus-visible\)\) \{\s*outline-color:\s*var\(--portal-agent-card-rule\);\s*\}/.test(
      css
    )
  )
  check('no collapsed-state selector (the SVG is hidden always)', !css.includes("aria-expanded='false'"))
  check(
    'the only !important is the paused-window spinner kill',
    (css.match(/!important/g) || []).length === 1 &&
      /:root\[data-renderer-animations-paused\][^{]*\{[^}]*animation: none !important;[^}]*\}/.test(css)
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
  check(
    'register writes the built stylesheet and follows a pref change',
    source.includes('style.textContent = buildCss($prefs.get())') &&
      /const unsubscribe = \$prefs\.subscribe\(\(\) => \{\s*style\.textContent = buildCss\(\$prefs\.get\(\)\)/.test(source)
  )
  check('dispose removes the style element', /style\.remove\(\)/.test(source))
  check(
    'hideLoadOlder gates core load-older row: off leaves base CSS, on appends the hide rule',
    api.buildCss({ hideLoadOlder: false }) === css &&
      api.buildCss({ hideLoadOlder: true }).includes(
        ".portal-sidebar [data-slot='portal-project-load-older'] {\n  display: none;\n}"
      ) &&
      !css.includes('portal-project-load-older') &&
      (api.buildCss({ hideLoadOlder: true }).match(/!important/g) || []).length === 1
  )
  check(
    'hideLoadOlder reaches the consumer and the settings page (checkbox)',
    source.includes('prefs.hideLoadOlder') &&
      source.includes('checked: Boolean(draft.hideLoadOlder)') &&
      source.includes("t('settings.hideLoadOlderLabel')") &&
      source.includes("t('settings.hideLoadOlderHint')")
  )

  // Prefs coercion: hand-edited storage must not poison the sweep.
  const prefsBlock = extract(source, ['const PREF_KEY =', 'function readPrefs()'])
  const prefsApi = prefsBlock
    ? new Function(`${prefsBlock}\nreturn { PREF_DEFAULTS, clampLimit, normalizeEasing, readPrefsFrom }`)()
    : null

  check('prefs block extracted', Boolean(prefsApi))
  if (prefsApi) {
    check(
      'defaults are 5 completed chats, the agent arc on, the project animation on, hiding the load-older row, core curves and no time window',
      prefsApi.PREF_DEFAULTS.limit === 5 &&
        prefsApi.PREF_DEFAULTS.agentArc === true &&
        prefsApi.PREF_DEFAULTS.projectAnim === true &&
        prefsApi.PREF_DEFAULTS.hideLoadOlder === true &&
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
      'an hours-era record keeps its limit, drops hours and defaults the arc, animation, load-older hide and curves',
      JSON.stringify(prefsApi.readPrefsFrom({ hours: 24, limit: 7 })) ===
        '{"limit":7,"agentArc":true,"projectAnim":true,"hideLoadOlder":true,"agentExpandEase":"cubic-bezier(0.45, 0, 0.55, 1)","agentCollapseEase":"ease-in"}'
    )
    check(
      'hideLoadOlder coercion: saved false stays false, a non-boolean falls back to the default',
      prefsApi.readPrefsFrom({ hideLoadOlder: false }).hideLoadOlder === false &&
        prefsApi.readPrefsFrom({ hideLoadOlder: 'no' }).hideLoadOlder === true &&
        prefsApi.readPrefsFrom({}).hideLoadOlder === true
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
      const originalParse = JSON.parse
      let parses = 0
      JSON.parse = text => {
        parses += 1
        return originalParse(text)
      }

      try {
        const raw = key('cache-probe-id')
        const first = latchApi.storedIdFromKey(raw)
        const second = latchApi.storedIdFromKey(raw)
        check(
          'parsed row keys are cached across reads (one JSON.parse per key)',
          first === 'cache-probe-id' && second === first && parses === 1,
          `parses=${parses}`
        )
      } finally {
        JSON.parse = originalParse
      }
    }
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
    source.includes('[data-working="true"]') &&
      source.includes("attr('data-working') === 'true'") &&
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
    'the live spinner stops when renderer animations are paused (hidden window)',
    /:root\[data-renderer-animations-paused\]\s+\.portal-session-item\[data-stk-live='true'\]\s+\.portal-session-row\s+\[data-slot='session-status'\]::after\s*\{\s*animation: none !important;\s*\}/.test(
      css
    )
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
  // chat under the agent runs; the expanded card's brand outline / collapsed
  // card's own 1px rule stay underneath.
  check(
    'agent arc CSS reuses core .arc-border in the brand colour over the card',
    css.includes(".portal-sidebar [data-slot='agent-heading'] > .arc-border.arc-row.stk-agent-arc {") &&
      css.includes('--arc-c1: var(--portal-text-brand);') &&
      css.includes('--arc-c2: color-mix(in srgb, var(--portal-text-brand) 45%, transparent);') &&
      css.includes('--arc-radius: var(--portal-sidebar-agent-radius);') &&
      css.includes('z-index: 2;')
  )
  check(
    'card rule stays under the arc and the brand outline is scoped to the expanded card',
    css.includes('outline-color: var(--portal-agent-card-rule);') &&
      css.includes(":has(.portal-agent-collapse[aria-expanded='true'])") &&
      css.includes('outline-color: color-mix(in srgb, var(--portal-text-brand) 60%, transparent);')
  )
  check(
    'the sweep snapshots clip animations before writes and runs the arc pass after the live marks',
    /const clipMotions = collectClipAnimations\(sidebar\)[\s\S]*?for \(const chats of sidebar\.querySelectorAll\('\.portal-project-chats'\)\)[\s\S]*?sweepLiveMarks\(sidebar, memo\)\s*\n\s*sweepAgentArcs\(sidebar, prefs\)\s*\n\s*retargetCollectedClips\(clipMotions, prefs\)/.test(
      strippedSidebar
    )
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
        `${motionBlock}\nreturn { PROJECT_MOTION_MS, PROJECT_MOTION_EASE, projectMotionFrames, startProjectMotion, toggleProjectMotion, projectCollapseTarget, projectExpandAnimates, projectMotions, knownProjectChats, projectOpenStates }`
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
      const { chats, calls } = makeChats()
      chats.style.overflow = 'clip'
      const tween = motionApi.startProjectMotion(chats, 0, 120)
      let reversals = 0
      let replays = 0
      Object.assign(tween, { playState: 'running', currentTime: 64, reverse() { reversals++ } })
      const toggle = () => motionApi.toggleProjectMotion(chats, () => { replays++ })
      const intercepted = toggle() && toggle()
      tween.fire('finish')
      check(
        'rapid toggles reverse the same tween without measuring again or replaying an obsolete close',
        intercepted && reversals === 2 && calls.length === 1 && !replays &&
          chats.style.overflow === 'clip' && !motionApi.projectMotions.size
      )

      chats.getBoundingClientRect = () => ({ height: 120 })
      toggle()
      const closing = calls[1]
      Object.assign(closing, { playState: 'running', currentTime: 90, reverse() { reversals++ } })
      toggle()
      toggle()
      closing.fire('finish')
      closing.fire('finish')
      check(
        'a collapse interrupted twice replays exactly once at its final endpoint',
        reversals === 4 && replays === 1 && calls.length === 2 && !motionApi.projectMotions.size
      )
      toggle()
      motionApi.projectMotions.get(chats).cancel()
      calls[2].fire('finish')
      check(
        'cancelling during collapse immediately restores overflow and prevents a late replay',
        replays === 1 && chats.style.overflow === 'clip' && !motionApi.projectMotions.size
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
    'dispose cancels in-flight project tweens and clears the motion map',
    source.includes('for (const entry of projectMotions.values())') &&
      source.includes('entry.cancel()') && source.includes('projectMotions.clear()')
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

  // E8: one sweep memoizes each row's DOM facts and parsed session key, so it
  // no longer queries the same row twice or forces a post-write getAnimations.
  {
    const counters = { qsa: 0, qsel: 0 }
    const matchesSimple = (node, token) => {
      let rest = token

      while (rest.length) {
        if (rest[0] === '.') {
          const m = /^\.([A-Za-z0-9_-]+)/.exec(rest)

          if (!m || !node.classList.contains(m[1])) {
            return false
          }

          rest = rest.slice(m[0].length)
        } else if (rest[0] === '[') {
          const close = rest.indexOf(']')

          if (close === -1) {
            return false
          }

          const expr = rest.slice(1, close).trim()
          const eq = expr.indexOf('=')

          if (eq === -1) {
            if (!node.hasAttribute(expr)) {
              return false
            }
          } else {
            const name = expr.slice(0, eq).trim()
            const value = expr
              .slice(eq + 1)
              .trim()
              .replace(/^['"]|['"]$/g, '')

            if (node.getAttribute(name) !== value) {
              return false
            }
          }

          rest = rest.slice(close + 1)
        } else if (rest.startsWith(':not(')) {
          const close = rest.indexOf(')')

          if (close === -1) {
            return false
          }

          if (matchesSimple(node, rest.slice(5, close))) {
            return false
          }

          rest = rest.slice(close + 1)
        } else if (/^[A-Za-z]/.test(rest)) {
          const m = /^([A-Za-z][A-Za-z0-9-]*)/.exec(rest)

          if (node.tagName.toLowerCase() !== m[1].toLowerCase()) {
            return false
          }

          rest = rest.slice(m[0].length)
        } else {
          return false
        }
      }

      return true
    }
    const matchesSelector = (node, selector) =>
      selector.split(',').some(raw => {
        const sel = raw.trim()

        if (!sel) {
          return false
        }

        const parts = sel.split(/\s+/)

        if (!matchesSimple(node, parts[parts.length - 1])) {
          return false
        }

        let ancestor = node.parentElement

        for (let i = parts.length - 2; i >= 0; i -= 1) {
          while (ancestor && !matchesSimple(ancestor, parts[i])) {
            ancestor = ancestor.parentElement
          }

          if (!ancestor) {
            return false
          }

          ancestor = ancestor.parentElement
        }

        return true
      })
    const makeNode = (tag, attrs = {}, text = '') => {
      const attrMap = new Map(Object.entries(attrs))
      const classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean))
      const node = {
        nodeType: 1,
        tagName: tag,
        children: [],
        parentNode: null,
        parentElement: null,
        style: {},
        textContent: text,
        scrollHeight: 100,
        value: '',
        classList: {
          contains: name => classes.has(name),
          add: name => classes.add(name)
        },
        getAttribute: name => (attrMap.has(name) ? attrMap.get(name) : null),
        setAttribute: (name, value) => {
          const str = String(value)
          attrMap.set(name, str)

          if (name === 'class') {
            classes.clear()
            str
              .split(/\s+/)
              .filter(Boolean)
              .forEach(item => classes.add(item))
          }
        },
        hasAttribute: name => attrMap.has(name),
        removeAttribute: name => {
          attrMap.delete(name)
        },
        matches: selector => matchesSelector(node, selector),
        closest: selector => {
          let current = node

          while (current) {
            if (current.nodeType === 1 && matchesSelector(current, selector)) {
              return current
            }

            current = current.parentNode
          }

          return null
        },
        appendChild: child => {
          child.parentNode = node
          child.parentElement = node
          node.children.push(child)
          return child
        },
        removeChild: child => {
          const at = node.children.indexOf(child)

          if (at !== -1) {
            node.children.splice(at, 1)
          }

          child.parentNode = null
          child.parentElement = null
          return child
        },
        remove: () => {
          if (node.parentNode) {
            node.parentNode.removeChild(node)
          }
        },
        insertAdjacentElement: () => {},
        querySelector: selector => {
          counters.qsel += 1
          return findOne(node, selector)
        },
        querySelectorAll: selector => {
          counters.qsa += 1
          return findAll(node, selector)
        },
        getAnimations: () => []
      }

      return node
    }
    const findAll = (root, selector) => {
      const found = []

      for (const child of root.children) {
        if (child.nodeType === 1) {
          if (matchesSelector(child, selector)) {
            found.push(child)
          }

          found.push(...findAll(child, selector))
        }
      }

      return found
    }
    const findOne = (root, selector) => {
      for (const child of root.children) {
        if (child.nodeType === 1) {
          if (matchesSelector(child, selector)) {
            return child
          }

          const inner = findOne(child, selector)

          if (inner) {
            return inner
          }
        }
      }

      return null
    }
    const body = makeNode('body')
    const document = {
      body,
      documentElement: body,
      querySelectorAll: selector => {
        counters.qsa += 1
        return findAll(body, selector)
      },
      querySelector: selector => {
        counters.qsel += 1
        return findOne(body, selector)
      },
      createElement: tag => makeNode(tag),
      addEventListener: () => {},
      removeEventListener: () => {}
    }
    const sidebar = makeNode('aside', { class: 'portal-sidebar' })
    body.appendChild(sidebar)

    for (let a = 0; a < 2; a += 1) {
      const agentGroup = makeNode('div', { 'data-slot': 'agent-group', 'aria-label': `Agent ${a}` })
      sidebar.appendChild(agentGroup)
      agentGroup.appendChild(makeNode('div', { 'data-slot': 'agent-heading' }))

      for (let p = 0; p < 4; p += 1) {
        const group = makeNode('div', { 'data-slot': 'portal-project-group' })
        agentGroup.appendChild(group)
        group.appendChild(makeNode('span', { class: 'portal-project-name' }, `P${a}-${p}`))
        group.appendChild(makeNode('button', { class: 'portal-project-row', 'aria-expanded': 'true' }))
        const chats = makeNode('div', { class: 'portal-project-chats' })
        group.appendChild(chats)
        const list = makeNode('div', { class: 'portal-session-list' })
        chats.appendChild(list)

        for (let c = 0; c < 6; c += 1) {
          const key = JSON.stringify(['conn', 'default', `s-${a}-${p}-${c}`])
          const item = makeNode('div', { class: 'portal-session-item', 'data-session-key': key })
          list.appendChild(item)
          const row = makeNode('div', { class: 'portal-session-row' })
          item.appendChild(row)
          row.appendChild(makeNode('span', { 'data-slot': 'session-status', 'data-state': 'idle' }))
          row.appendChild(makeNode('span', { class: 'portal-type-slot' }))
        }
      }
    }

    const perfApi = new Function(
      'atom', 'useState', 'jsx', 'jsxs', 'Button', 'Input', 'host', 'usePluginI18n', 'useValue', 'document',
      `${block}\nreturn { sweep, $prefs, PREF_DEFAULTS, createSweepMemo, prefetchListUnits, unitInfo }`
    )(
      atomStub, v => [v, () => {}], () => null, () => null, () => null, () => null,
      {
        notify() {},
        state: {
          busy: { get: () => false },
          busyBySession: { get: () => ({}) },
          focusedSessionId: { get: () => '' },
          focusedStoredSessionId: { get: () => '' }
        }
      },
      () => key => key, v => v, document
    )
    perfApi.$prefs.set({ ...perfApi.PREF_DEFAULTS, limit: 50 })
    perfApi.sweep()
    check(
      'one sidebar sweep queries each project list once, not each row (48 rows / 8 lists: 16 qsa / 43 qsel here, was 56 / 43)',
      counters.qsa <= 20 && counters.qsel <= 46,
      `qsa=${counters.qsa} qsel=${counters.qsel}`
    )

    // Parity: the one-query prefetch must build exactly the record the per-unit
    // fallback builds. A row node's OWN data-session-key / aria-current /
    // data-working must not be read as a descendant match (the old
    // unit.querySelectorAll excluded the node itself); a cluster must keep its
    // nested rows' facts.
    {
      const list = makeNode('div', { class: 'portal-session-list' })
      const item = makeNode('div', {
        class: 'portal-session-item',
        'data-session-key': JSON.stringify(['conn', 'default', 'own-id']),
        'aria-current': 'page',
        'data-working': 'true'
      })
      list.appendChild(item)
      const row = makeNode('div', { class: 'portal-session-row' })
      item.appendChild(row)
      row.appendChild(makeNode('span', { 'data-slot': 'session-status', 'data-state': 'working' }))
      row.appendChild(makeNode('span', { class: 'portal-type-slot' }))
      const cluster = makeNode('div', { class: 'portal-session-cluster' })
      list.appendChild(cluster)
      const inner = makeNode('div', {
        class: 'portal-session-item',
        'data-session-key': JSON.stringify(['conn', 'default', 'inner-id']),
        'data-provisional': 'true'
      })
      cluster.appendChild(inner)
      inner.appendChild(makeNode('span', { 'data-slot': 'session-status', 'data-state': 'stalled' }))

      const memo = perfApi.createSweepMemo()
      perfApi.prefetchListUnits(list, memo)
      const recordOf = record =>
        JSON.stringify({
          marks: record.marks.length,
          ids: record.ids,
          storedId: record.storedId,
          coreState: record.coreState,
          working: record.working,
          selected: record.selected,
          provisional: record.provisional,
          typeSlot: Boolean(record.typeSlot)
        })
      const same = [item, cluster].every(unit =>
        memo.units.has(unit) && recordOf(perfApi.unitInfo(unit, memo)) === recordOf(perfApi.unitInfo(unit, null))
      )
      const own = perfApi.unitInfo(item, null)
      const nested = perfApi.unitInfo(cluster, null)
      const cachedItem = perfApi.unitInfo(item, memo)
      check(
        'the prefetched memo record equals the per-unit fallback for a row and a cluster (own key read once, never as a descendant match)',
        same &&
          cachedItem.ids.join(',') === 'own-id' &&
          cachedItem.working === false &&
          cachedItem.selected === false &&
          own.ids.join(',') === 'own-id' &&
          nested.ids.join(',') === 'inner-id' &&
          nested.provisional === true &&
          nested.coreState === 'stalled',
        `same=${same} cached=${JSON.stringify({ ids: cachedItem.ids, working: cachedItem.working, selected: cachedItem.selected })}`
      )
    }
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
  {
    const specificityOf = selector => {
      const ids = (selector.match(/#[A-Za-z_-][\w-]*/g) || []).length
      const classes = (selector.match(/\.[A-Za-z_-][\w-]*|\[[^\]]+\]|:(?!:)[A-Za-z_-][\w-]*/g) || []).length

      return [ids, classes]
    }
    const compare = (a, b) => a[0] - b[0] || a[1] - b[1]
    const coreMask =
      ":root[data-shell='portal'] [data-chat-surface][data-session-switching] [data-slot='aui_thread-viewport']:not([data-hud-shell] *)"

    check(
      'all fade rules are portal-shell scoped (classic shell untouched)',
      api.VIEWPORT.startsWith(":root[data-shell='portal'] ") &&
        api.SWITCHING.startsWith(":root[data-shell='portal'] ") &&
        api.SKIPPED.startsWith(":root[data-shell='portal'] ")
    )
    check(
      'the draft skip rule out-ranks the core portal mask without !important',
      api.SKIPPED.startsWith(":root[data-shell='portal'] ") &&
        compare(specificityOf(api.SKIPPED), specificityOf(coreMask)) > 0 &&
        !css.includes('!important'),
      `skipped=${specificityOf(api.SKIPPED)} core=${specificityOf(coreMask)}`
    )
  }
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

  // Without MutationObserver the initial stamp and route watch still run.
  {
    const surfaces = []
    const noObsDoc = {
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
    const noObsWin = { location: { hash: '#/', pathname: '/' } }
    const frames = []
    const savedRaf = globalThis.requestAnimationFrame
    const savedCancel = globalThis.cancelAnimationFrame
    const savedObserver = globalThis.MutationObserver
    let cancelled = 0

    globalThis.requestAnimationFrame = fn => {
      frames.push(fn)

      return frames.length
    }
    globalThis.cancelAnimationFrame = () => {
      cancelled += 1
    }
    delete globalThis.MutationObserver

    try {
      const noObsApi = makeInstance(noObsDoc, noObsWin)
      const noObsDisposers = []
      const noObsSurface = surfaceStub()

      surfaces.push(noObsSurface)
      noObsSurface.setAttribute('data-session-switching')
      noObsApi.plugin.register({
        storage: { get: (key, fallback) => fallback, set() {} },
        i18n: { register: () => () => {} },
        onDispose: fn => noObsDisposers.push(fn)
      })
      const stampedWithoutObserver = noObsSurface.hasAttribute('data-csf-skip')
      const frameArmedWithoutObserver = frames.length

      noObsDisposers[0]()
      check(
        'without MutationObserver, register still stamps a draft surface and arms the route watch',
        stampedWithoutObserver === true &&
          frameArmedWithoutObserver === 1 &&
          noObsSurface.hasAttribute('data-csf-skip') === false &&
          cancelled === 1
      )
    } finally {
      globalThis.requestAnimationFrame = savedRaf
      globalThis.cancelAnimationFrame = savedCancel

      if (savedObserver === undefined) {
        delete globalThis.MutationObserver
      } else {
        globalThis.MutationObserver = savedObserver
      }
    }
  }

  // With the fade off from the start, stopWatching never swept the document.
  {
    const disabledQueries = []
    const disabledDoc = {
      head: { appendChild: () => {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', remove() {} }),
      querySelectorAll: sel => {
        disabledQueries.push(sel)

        return []
      }
    }
    const disabledApi = makeInstance(disabledDoc)
    const disabledDisposers = []

    disabledApi.plugin.register({
      storage: {
        get: (key, fallback) =>
          key === 'prefs' ? { durationMs: 0, translatePx: 0, easing: 'linear' } : fallback,
        set() {}
      },
      i18n: { register: () => () => {} },
      onDispose: fn => disabledDisposers.push(fn)
    })
    disabledDisposers[0]()
    check(
      'with the fade off from the start, stopWatching never runs a document-wide skip sweep',
      disabledQueries.length === 0,
      disabledQueries.join(',')
    )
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
    'defaults: resting rule declares only the fade transition (220ms ease-out)',
    /^\s*\{\s*transition: opacity 220ms ease-out;\s*\}$/.test(base) && !base.includes('opacity: 0'),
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
    'easing reaches the transition (snap uses the bubble entry curve)',
    api.buildCss({ ...api.PREF_DEFAULTS, easing: 'ease-out' }).includes(
      'transition: opacity 220ms ease-out;'
    ) &&
      api.buildCss({ ...api.PREF_DEFAULTS, easing: 'snap' }).includes(
        'transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1);'
      )
  )

  // Preference coercion: a hand-edited storage record must not poison the CSS.
  check(
    'duration clamps to 0..1000 and falls back on garbage',
    api.clampDuration(-5) === 0 &&
      api.clampDuration(9999) === 1000 &&
      api.clampDuration('240') === 240 &&
      api.clampDuration('abc') === 220 &&
      api.clampDuration('') === 220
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
    'easing accepts only the listed curves, else falls back to the default',
    api.normalizeEasing('linear') === 'linear' &&
      api.normalizeEasing('ease-out') === 'ease-out' &&
      api.normalizeEasing('snap') === 'snap' &&
      api.normalizeEasing('steps(4)') === 'ease-out' &&
      api.normalizeEasing(undefined) === 'ease-out'
  )
  check(
    'readPrefsFrom(garbage) yields the defaults',
    JSON.stringify(api.readPrefsFrom({ durationMs: 'x', translatePx: {}, easing: 'bogus' })) ===
      JSON.stringify(api.PREF_DEFAULTS) && JSON.stringify(api.readPrefsFrom(null)) === JSON.stringify(api.PREF_DEFAULTS)
  )
  check(
    'easing options in the bundle match the accepted list',
    api.EASINGS.join(',') === 'snap,ease-out,ease,linear' &&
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
      created[0].textContent.includes('transition: opacity 320ms ease-out;')
  )

  api.savePrefs({ durationMs: 99999, translatePx: -999, easing: 'bogus' })

  check(
    'out-of-range and bogus values clamp before they reach the CSS',
    storageData[api.PREF_KEY]?.durationMs === 1000 &&
      storageData[api.PREF_KEY]?.translatePx === -24 &&
      storageData[api.PREF_KEY]?.easing === 'ease-out' &&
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

  // E9: durationMs = 0 disables the observer, the route watch and skip stamps;
  // enabling starts them and disabling tears them down and clears stamps.
  {
    const savedObserver = globalThis.MutationObserver
    const savedRaf = globalThis.requestAnimationFrame
    const savedCancel = globalThis.cancelAnimationFrame
    const surfaces = []
    const observerInstances = []
    let rafCalls = 0
    let cancelled = 0
    let storedPrefs = { durationMs: 0 }

    globalThis.MutationObserver = class {
      constructor(callback) {
        this.callback = callback
        this.observed = 0
        this.disconnected = 0
        observerInstances.push(this)
      }
      observe() {
        this.observed += 1
      }
      disconnect() {
        this.disconnected += 1
      }
    }
    globalThis.requestAnimationFrame = () => {
      rafCalls += 1
      return rafCalls
    }
    globalThis.cancelAnimationFrame = () => {
      cancelled += 1
    }

    try {
      const surface = surfaceStub()
      surface.setAttribute('data-session-switching')
      surfaces.push(surface)
      const e9Doc = {
        head: { appendChild: () => {} },
        getElementById: () => null,
        createElement: () => ({ id: '', textContent: '', remove() {} }),
        documentElement: {},
        querySelectorAll: sel => {
          if (sel === '[data-chat-surface]') {
            return surfaces
          }

          if (sel === '[data-chat-surface][data-session-switching]') {
            return surfaces.filter(item => item.hasAttribute('data-session-switching'))
          }

          if (sel === '[data-csf-skip]') {
            return surfaces.filter(item => item.hasAttribute('data-csf-skip'))
          }

          return []
        }
      }
      const e9Win = { location: { hash: '#/', pathname: '/' } }
      const e9Api = makeInstance(e9Doc, e9Win)
      const e9Disposers = []

      e9Api.plugin.register({
        storage: {
          get: (key, fallback) => (key === 'prefs' ? storedPrefs : fallback),
          set: (key, value) => {
            if (key === 'prefs') {
              storedPrefs = value
            }
          }
        },
        i18n: { register: () => () => {} },
        onDispose: fn => e9Disposers.push(fn)
      })
      check(
        'durationMs 0 registers without an observer, a route frame or a skip stamp',
        observerInstances.length === 0 && rafCalls === 0 && !surface.hasAttribute('data-csf-skip')
      )
      e9Api.savePrefs({ durationMs: 360 })
      check(
        're-enabling the fade starts the observer and stamps the draft surface',
        observerInstances.length === 1 &&
          observerInstances[0].observed === 1 &&
          surface.hasAttribute('data-csf-skip')
      )
      e9Api.savePrefs({ durationMs: 0 })
      check(
        'turning the fade off disconnects the observer, cancels the frame and clears every stamp',
        observerInstances[0].disconnected === 1 && cancelled >= 1 && !surface.hasAttribute('data-csf-skip')
      )
      e9Api.savePrefs({ durationMs: 300 })
      check(
        'turning the fade back on observes again and re-stamps',
        observerInstances[0].observed === 2 && surface.hasAttribute('data-csf-skip')
      )
      e9Disposers.forEach(fn => fn())
    } finally {
      globalThis.MutationObserver = savedObserver
      globalThis.requestAnimationFrame = savedRaf
      globalThis.cancelAnimationFrame = savedCancel
    }
  }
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
    'createChatSwitchFadeModule',
    'createNewChatModule',
    'createTabsModule',
    'createQuickCommandsModule'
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
    'atom', 'useState', 'useEffect', 'jsx', 'jsxs', 'Button', 'Checkbox', 'host', 'usePluginI18n', 'useValue',
    'createBubbleLayoutModule', 'createBubbleProcessModule', 'createSidebarToolkitModule', 'createChatSwitchFadeModule', 'createNewChatModule', 'createTabsModule', 'createQuickCommandsModule',
    `${shell}\nreturn { plugin, $switches, saveSwitches, readSwitches, VENEER_ID }`
  )
  const modState = {}
  const modFactory = (ns, withSettings = true) => () => {
    const state = (modState[ns] = { starts: 0, stops: 0 })
    const settingsBlock = () => null

    settingsBlock.ns = ns

    return {
      messages: { zh: { settings: {} }, en: { settings: {} } },
      settings: withSettings ? settingsBlock : undefined,
      register(scope) {
        state.starts += 1
        scope.onDispose(() => {
          state.stops += 1
        })
        state.eventOff = scope.onEvent('message.start', () => {})
      }
    }
  }
  // The newchat stub declares copy beyond zh/en: the shell must merge every
  // locale a module carries into the registered bundles.
  const newchatBaseFactory = modFactory('newchat', false)
  const localeNewchatFactory = () => {
    const mod = newchatBaseFactory()

    mod.messages = {
      zh: { ghost: '无标题对话' },
      en: { ghost: 'Untitled chat' },
      ja: { ghost: '無題のチャット' }
    }

    return mod
  }
  // a second module declaring the same ja locale: the merge must keep both ns
  const layoutBaseFactory = modFactory('layout')
  const localeLayoutFactory = () => {
    const mod = layoutBaseFactory()

    mod.messages = { zh: { x: '甲' }, en: { x: 'a' }, ja: { x: 'あ' } }

    return mod
  }
  const api = run(
    atomStub,
    v => [v, () => {}],
    () => {},
    (type, props) => ({ type, props }),
    (type, props) => ({ type, props }),
    () => null,
    () => null,
    { notify() {} },
    () => key => key,
    source => (source && typeof source.get === 'function' ? source.get() : source),
    localeLayoutFactory, modFactory('process'), modFactory('sidebar'), modFactory('fade'), localeNewchatFactory, modFactory('tabs', false), modFactory('commands')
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
    calls.i18n === 1 &&
      ['layout', 'process', 'sidebar', 'fade', 'tabs', 'newchat', 'commands', 'veneer'].every(
        ns => Boolean(calls.bundles.zh[ns]) && Boolean(calls.bundles.en[ns])
      ))

  check(
    'module locale bundles beyond zh/en merge per locale without dropping sibling namespaces',
    calls.bundles.ja?.newchat?.ghost === '無題のチャット' &&
      calls.bundles.ja?.layout?.x === 'あ' &&
      calls.bundles.zh?.newchat?.ghost === '无标题对话' &&
      calls.bundles.en?.newchat?.ghost === 'Untitled chat' &&
      calls.bundles.zh?.layout?.x === '甲' &&
      calls.bundles.en?.layout?.x === 'a'
  )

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
    ...['layout', 'process', 'sidebar', 'fade', 'tabs', 'newchat', 'commands'].flatMap(ns => [`switches.${ns}.label`, `switches.${ns}.hint`])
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
      'chat-switch fade 220 ms, offset 0, ease-out',
      'commands injects a bolt button right of the composer +',
      'opens a same-width command panel above the input',
      'default 执行, 修复, 旁问, 计划, 评审, 审查, 精简, 复盘, 盘点 plus 继续, 确认问题, 问答, 修改, 初始化, 后台, 提交并推送'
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
  check('the tabs module starts by default too and owns no knobs block', modState.tabs.starts === 1 && modState.tabs.stops === 0)
  check('the newchat module starts by default too and owns no knobs block', modState.newchat?.starts === 1 && modState.newchat?.stops === 0)
  check('the commands module starts by default too', modState.commands?.starts === 1 && modState.commands?.stops === 0)
  api.saveSwitches({ newchat: false })
  check('disabling newchat stops only newchat', modState.newchat?.stops === 1 && modState.tabs.stops === 0 && modState.fade.stops === 0)
  api.saveSwitches({ newchat: true })
  check('re-enabling newchat starts it again without touching tabs', modState.newchat?.starts === 2 && modState.tabs.starts === 1)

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
    ['layout', 'process', 'sidebar', 'fade', 'commands'].every(ns => initialBlocks.includes(ns)) && initialBlocks.length === 5,
    JSON.stringify(initialBlocks)
  )

  api.saveSwitches({ layout: false })
  check('disabling layout stops only layout', modState.layout.stops === 1 && modState.process.stops === 0 && modState.sidebar.stops === 0 && modState.fade.stops === 0)
  check('switches persist under the veneer storage key', storageData['switches']?.layout === false && storageData['switches']?.process === true)
  const blocksAfterLayoutOff = renderedBlocks()
  check(
    'a switched-off module knobs block is hidden on the Veneer page',
    !blocksAfterLayoutOff.includes('layout') &&
      ['process', 'sidebar', 'fade', 'commands'].every(ns => blocksAfterLayoutOff.includes(ns)) &&
      blocksAfterLayoutOff.length === 4,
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

// ── 2f-commands. veneer commands module: "+" menu row + quick commands panel ──
async function quickCommandsChecks() {
  console.log('\n[logic] veneer · commands module (injected button right of "+" + outside-above panel)')
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'desktop', 'plugin.js'), 'utf8')
  const fnStart = source.indexOf('function createQuickCommandsModule() {')

  check('commands module present in the generated bundle', fnStart !== -1)
  if (fnStart === -1) {
    return
  }

  const factoryText = source.slice(fnStart)
  const openBrace = factoryText.indexOf('{')
  const body = factoryText.slice(openBrace + 1, factoryText.trimEnd().lastIndexOf('}'))
  const moduleReturn = body.lastIndexOf('return {')
  check('commands factory holds one default export return', moduleReturn !== -1)
  if (moduleReturn === -1) {
    return
  }

  const wrapped =
    `function build() {\n${body.slice(0, moduleReturn)}const plugin = {${body.slice(moduleReturn + 'return {'.length)}\n` +
    'return { plugin, ID, PREF_KEY, PREF_DEFAULTS, DEFAULT_COMMANDS, MAX_COMMANDS, LABEL_MAX, PROMPT_MAX, ' +
    'chipToken, refLabel, expandTokens, TOOL_REF_RE, sortByColor, ' +
    'STYLE_ID, CSS, CHIP_COLORS, CHIP_COLOR_KEYS, MESSAGES, FALLBACK_STRINGS, normalizeCommand, normalizeCommands, ' +
    'readPrefsFrom, savePrefs, chipStyle, focusedSession, clearButtonActive, togglePanel, scanComposers, ' +
    'parseSkillCatalog, refreshSkills, skillUsable, skillText, chipTooltip, $skills, NO_SKILL, SKILL_MAX, ' +
    'MAX_HOISTED_SKILLS, ' +
    'createButton, closePanel, buildPanel, BUTTON_ATTR, PANEL_ATTR, CHIP_ATTR, ICON, SettingsPage }\n}'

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
  const calls = { getDraft: [], setDraft: [], notify: [], request: [], focused: 'rt-1', draftText: null, setOk: true }
  // What the stub gateway answers for `commands.catalog` (the slash palette the
  // composer reads): two skills + one built-in pair that is not a skill.
  const catalogPayload = {
    pairs: [
      ['/bg', 'Run a prompt in a background session'],
      ['/btw', 'Ask a side question about this conversation'],
      ['/docx', 'Edit Word documents'],
      ['/git-ops', 'Git operations'],
      ['/new', 'Start a new session'],
      ['/plan', 'Write a markdown implementation plan'],
      ['/refine', 'Review this conversation now and save lessons']
    ],
    skills: {
      '/docx': { usage: 0, origin: 'bundled' },
      '/git-ops': { usage: 12, origin: 'local' }
    }
  }
  let useStateImpl = value => [typeof value === 'function' ? value() : value, () => {}]
  const hostStub = {
    state: { focusedSessionId: { get: () => calls.focused } },
    request: (method, params) => {
      calls.request.push([method, params])

      return Promise.resolve(method === 'commands.catalog' ? catalogPayload : {})
    },
    composer: {
      getDraft: target => {
        calls.getDraft.push(target)

        return Promise.resolve(calls.draftText)
      },
      setDraft: (target, text) => {
        calls.setDraft.push([target, text])

        return Promise.resolve(calls.setOk)
      }
    },
    notify: payload => calls.notify.push(payload)
  }
  const tag = (type, props, key) => ({ type, props, key: key ?? null })
  const ui = {
    jsx: tag,
    jsxs: tag,
    Button: 'Button',
    Input: 'Input',
    Select: 'Select',
    SelectContent: 'SelectContent',
    SelectItem: 'SelectItem',
    SelectTrigger: 'SelectTrigger',
    SelectValue: 'SelectValue',
    Textarea: 'Textarea'
  }

  // ── tiny DOM for the injected button + outside-above panel ───────────────
  const dom = { inserts: [], nodes: [], observers: [], styles: [] }
  const makeNode = tag => {
    const node = {
      tag,
      attrs: {},
      children: [],
      parentNode: null,
      listeners: {},
      textContent: '',
      innerHTML: '',
      removed: false,
      style: { props: {}, setProperty(name, value) { this.props[name] = value } },
      setAttribute(name, value) {
        this.attrs[name] = String(value)
      },
      removeAttribute(name) {
        delete this.attrs[name]
      },
      addEventListener(type, fn) {
        ;(this.listeners[type] ||= []).push(fn)
      },
      click(event = { preventDefault() {}, stopPropagation() {} }) {
        ;(this.listeners.click || []).forEach(fn => fn(event))
      },
      appendChild(child) {
        child.parentNode = this
        this.children.push(child)

        return child
      },
      insertBefore(child, ref) {
        child.parentNode = this
        const at = ref ? this.children.indexOf(ref) : -1

        if (at === -1) {
          this.children.push(child)
        } else {
          this.children.splice(at, 0, child)
        }

        return child
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter(child => child !== this)
          this.parentNode = null
        }

        this.removed = true
      },
      get firstChild() {
        return this.children[0] || null
      },
      closest() {
        return null
      }
    }

    dom.nodes.push(node)

    return node
  }
  const strip = makeNode('div')
  const dock = makeNode('div')
  const attachEl = makeNode('button')
  attachEl.insertAdjacentElement = (position, el) => {
    dom.inserts.push([position, el])
    el.parentNode = container
    container.children.push(el)

    return el
  }
  const iconEl = { closest: selector => (selector === 'button' ? attachEl : null) }
  const container = makeNode('div')
  container.querySelector = selector => {
    if (selector === '[data-veneer-qc-btn]') {
      return container.children.find(child => child && child.attrs && 'data-veneer-qc-btn' in child.attrs) || null
    }

    if (selector === '.codicon-add') {
      return iconEl
    }

    if (selector === 'button') {
      return attachEl
    }

    return null
  }
  dock.querySelector = selector => (selector === '[data-slot="composer-above"]' ? strip : null)
  const documentStub = {
    head: { appendChild: el => dom.styles.push(el) },
    body: {},
    getElementById: id => dom.styles.find(el => el.id === id) || null,
    createElement: tag => {
      if (tag === 'style') {
        return {
          id: '',
          textContent: '',
          removed: false,
          remove() {
            this.removed = true
          }
        }
      }

      return makeNode(tag)
    },
    querySelectorAll: selector => {
      if (selector === '[data-slot="composer-leading-actions"]') {
        return [container]
      }

      if (selector === '[data-veneer-qc-btn]') {
        return dom.nodes.filter(node => 'data-veneer-qc-btn' in node.attrs && !node.removed)
      }

      if (selector === '[data-veneer-qc-btn][data-open]') {
        return dom.nodes.filter(
          node => 'data-veneer-qc-btn' in node.attrs && 'data-open' in node.attrs && !node.removed
        )
      }

      return []
    }
  }
  class MutationObserverStub {
    constructor(callback) {
      this.callback = callback
      this.observed = null
      this.disconnected = false
      dom.observers.push(this)
    }

    observe(target, options) {
      this.observed = { target, options }
    }

    disconnect() {
      this.disconnected = true
    }
  }

  const api = new Function(
    'atom', 'useState', 'useEffect', 'jsx', 'jsxs', 'Button', 'host', 'Input', 'Select', 'SelectContent', 'SelectItem',
    'SelectTrigger', 'SelectValue', 'Textarea', 'usePluginI18n', 'useValue', 'document', 'MutationObserver',
    'COMPOSER_AREAS',
    `${wrapped}\nreturn build();`
  )(
    atomStub,
    (...args) => useStateImpl(...args),
    () => {},
    ui.jsx, ui.jsxs, ui.Button, hostStub, ui.Input, ui.Select, ui.SelectContent, ui.SelectItem, ui.SelectTrigger,
    ui.SelectValue, ui.Textarea,
    () => key => key,
    value => (value && typeof value.get === 'function' ? value.get() : value),
    documentStub,
    MutationObserverStub,
    { middleware: 'composer.middleware' }
  )

  check('module id + pref key are the stable names', api.ID === 'quick-commands' && api.PREF_KEY === 'prefs')
  check(
    'default commands are the trimmed 16, each with a palette colour and no category field',
    api.PREF_DEFAULTS.commands.length === 16 &&
      ['执行', '修复'].every(label =>
        api.PREF_DEFAULTS.commands.some(command => command.label === label)
      ) &&
      // The six removed defaults stay out of the list.
      ['测试', '总结', '解释', '查一下', '增加需求', '定位到'].every(
        label => !api.PREF_DEFAULTS.commands.some(command => command.label === label)
      ) &&
      api.PREF_DEFAULTS.commands.every(
        command => api.CHIP_COLOR_KEYS.includes(command.color) && !('category' in command)
      ) &&
      api.PREF_DEFAULTS.commands.every(
        command => command.label && (command.prompt || command.skill) && api.CHIP_COLOR_KEYS.includes(command.color)
      ) &&
      // A skill-bound default ships an EMPTY prompt (the chip expands to the bare
      // slash); the prompt box stays editable when someone wants one back.
      api.PREF_DEFAULTS.commands.every(command =>
        command.skill ? command.prompt === '' : Boolean(command.prompt)
      ) &&
      new Set(api.PREF_DEFAULTS.commands.map(command => command.label)).size ===
        api.PREF_DEFAULTS.commands.length &&
      api.PREF_DEFAULTS.commands.some(
        command => command.label === '问答' && command.prompt === '只读回答，不做修改：' && command.color === 'ask'
      ) &&
      api.PREF_DEFAULTS.commands.some(command => command.label === '修改' && command.prompt === '按下面说的修改：') &&
      api.PREF_DEFAULTS.commands.some(
        command => command.label === '继续' && command.prompt === '继续。' && command.color === 'neutral'
      ) &&
      api.PREF_DEFAULTS.commands.some(
        command => command.label === '确认问题' &&
          command.prompt === '逐条核验 reviewer 给出的意见是否真的存在，给出证据，不成立就说明；只确认，不要修改。' &&
          command.color === 'debug' &&
          !command.skill
      ) &&
      api.PREF_DEFAULTS.commands.some(
        command =>
          command.label === '提交并推送' &&
          command.prompt === '提交并推送当前对话修改/增加/删除的文件。' &&
          !command.skill
      ) &&
      api.PREF_DEFAULTS.commands.filter(command => command.skill).length === 10 &&
      ['修复|systematic-debugging', '旁问|btw', '计划|plan', '评审|requesting-code-review', '审查|review', '精简|simplify-code', '复盘|refine', '盘点|codebase-inspection', '初始化|init', '后台|bg'].every(pair => {
        const [label, skill] = pair.split('|')

        return api.PREF_DEFAULTS.commands.some(
          command => command.label === label && command.skill === skill && command.prompt === ''
        )
      }) &&
      api.PREF_DEFAULTS.commands
        .filter(command => !command.skill)
        .every(command => command.label === '执行' ? command.prompt === '执行' : /[。：]$/.test(command.prompt))
  )

  // i18n parity: the settings page reads `settings.*`, the DOM panel reads the rest.
  const zhPaths = leafPaths(api.MESSAGES.zh).sort()
  const enPaths = leafPaths(api.MESSAGES.en).sort()
  const requiredCopy = [
    'menuLabel',
    'close',
    'empty',
    'insertFailed',
    'settings.intro',
    'settings.labelPlaceholder',
    'settings.promptPlaceholder',
    'settings.add',
    'settings.edit',
    'settings.done',
    'settings.untitled',
    'settings.remove',
    'settings.limit',
    'settings.droppedHint',
    'settings.noSkill',
    'settings.skillHint',
    ...api.CHIP_COLOR_KEYS.map(key => `settings.colors.${key}`),
    'button.save',
    'button.fill',
    'button.reset',
    'toast.saved'
  ]
  const missingCopy = requiredCopy.filter(key => !hasCopy(api.MESSAGES.zh, key) || !hasCopy(api.MESSAGES.en, key))
  check(
    'commands copy carries the same leaf keys in zh and en and every consumed key resolves',
    JSON.stringify(zhPaths) === JSON.stringify(enPaths) && missingCopy.length === 0,
    missingCopy.join(', ')
  )
  check(
    'DOM fallbacks cover every key the injected button and panel read',
    ['menuLabel', 'close', 'empty', 'insertFailed'].every(
      key => typeof api.FALLBACK_STRINGS[key] === 'string' && api.FALLBACK_STRINGS[key].length > 0
    )
  )

  // Preference coercion: a hand-edited record must not poison the panel.
  const defaults = api.PREF_DEFAULTS.commands.map(command => ({ ...command }))
  check(
    'a missing / garbage record yields the defaults',
    JSON.stringify(api.readPrefsFrom(null).commands) === JSON.stringify(defaults) &&
      JSON.stringify(api.readPrefsFrom({ commands: 'x' }).commands) === JSON.stringify(defaults) &&
      JSON.stringify(api.readPrefsFrom({}).commands) === JSON.stringify(defaults)
  )
  check(
    'an EMPTY command list is a real value, not a fallback to defaults',
    Array.isArray(api.readPrefsFrom({ commands: [] }).commands) && api.readPrefsFrom({ commands: [] }).commands.length === 0
  )
  check(
    'a stored record from before the empty-prompt defaults is migrated once: shipped bound prompts clear, user edits stay, missing shipped defaults are added',
    (() => {
      const legacy = api.readPrefsFrom({
        commands: [
          { label: '修复', prompt: '修复这个问题。', color: 'debug', skill: 'systematic-debugging' },
          { label: '计划', prompt: '先出一份实施计划，不要动代码。', color: 'plan', skill: 'plan' },
          { label: '评审', prompt: '评审一下当前改动，重点看并发。', color: 'plan', skill: 'requesting-code-review' },
          { label: '盘点', prompt: '盘点这个仓库的代码量与依赖。', color: 'spec', skill: 'docx' },
          { label: '问答', prompt: '只读回答，不做修改：', color: 'ask' },
          { label: '自定义', prompt: '自定提示。', color: 'neutral', skill: 'bg' }
        ]
      })

      return (
        legacy.promptDefaults === 3 &&
        JSON.stringify(legacy.commands.map(command => [command.label, command.prompt])) ===
          JSON.stringify([
            ['执行', '执行'],
            ['继续', '继续。'],
            ['修复', ''],
            ['旁问', ''],
            ['计划', ''],
            ['评审', '评审一下当前改动，重点看并发。'],
            ['审查', ''],
            ['确认问题', '逐条核验 reviewer 给出的意见是否真的存在，给出证据，不成立就说明；只确认，不要修改。'],
            ['精简', ''],
            ['复盘', ''],
            ['盘点', '盘点这个仓库的代码量与依赖。'],
            ['问答', '只读回答，不做修改：'],
            ['修改', '按下面说的修改：'],
            ['初始化', ''],
            ['后台', ''],
            ['提交并推送', '提交并推送当前对话修改/增加/删除的文件。'],
            ['自定义', '自定提示。']
          ])
      )
    })()
  )
  check(
    'a marked record also gains the defaults shipped since (审查 / 确认问题) once',
    (() => {
      const upgraded = api.readPrefsFrom({
        promptDefaults: 2,
        commands: [{ label: '修复', prompt: '', color: 'debug', skill: 'systematic-debugging' }]
      })

      return (
        upgraded.promptDefaults === 3 &&
        upgraded.commands.length === 16 &&
        upgraded.commands.some(command => command.label === '审查' && command.skill === 'review') &&
        upgraded.commands.some(command => command.label === '确认问题' && !command.skill)
      )
    })()
  )
  check(
    'a stamped record is never migrated again, even if a legacy prompt is typed back in',
    (() => {
      const typed = api.readPrefsFrom({
        promptDefaults: 3,
        commands: [{ label: '修复', prompt: '修复这个问题。', color: 'debug', skill: 'systematic-debugging' }]
      })

      return typed.promptDefaults === 3 && typed.commands[0].prompt === '修复这个问题。'
    })()
  )
  check(
    'invalid rows are dropped, valid ones trimmed, unknown colours fall back to neutral',
    JSON.stringify(
      api.readPrefsFrom({
        promptDefaults: 3,
        commands: [
          { label: ' A ', prompt: ' P ', category: ' 分组 ', color: 'blue' },
          { label: '', prompt: 'x' },
          'junk',
          { label: 'B', prompt: '' },
          { label: 'C', prompt: 'Q', extra: 1, color: 'neon' }
        ]
      }).commands
    ) ===
      JSON.stringify([
        { label: 'A', prompt: 'P', color: 'ask', skill: '' },
        { label: 'C', prompt: 'Q', color: 'neutral', skill: '' }
      ])
  )
  check(
    'duplicate labels drop the later row, stored name fields are ignored, chip tokens quote whitespace labels',
    JSON.stringify(
      api.readPrefsFrom({
        promptDefaults: 3,
        commands: [
          { label: '执行', name: 'exec', prompt: '执行' },
          { label: '修复', prompt: '修复。' },
          { label: '执行', prompt: '重复标签' }
        ]
      }).commands
    ) ===
      JSON.stringify([
        { label: '执行', prompt: '执行', color: 'neutral', skill: '' },
        { label: '修复', prompt: '修复。', color: 'neutral', skill: '' }
      ]) &&
      api.chipToken('执行') === '@tool:执行' &&
      api.chipToken('查 一下') === '@tool:`查 一下`' &&
      api.chipToken('a"b c') === "@tool:`a\"b c`" &&
      api.chipToken('') === '' &&
      api.chipToken('a`b c') === '@tool:"a`b c"' &&
      api.refLabel('`查 一下`') === '查 一下' &&
      api.refLabel('执行') === '执行'
  )
  // A label's internal runs of whitespace are squeezed on save, so the stored
  // label, the token written into the draft and the value read back all agree.
  {
    const spaced = api.normalizeCommand({ label: '  查   一下\t指令 ', prompt: 'P' })
    const token = api.chipToken(spaced.label)
    const raw = [...token.matchAll(new RegExp(api.TOOL_REF_RE.source, 'g'))][0]
    check(
      'internal whitespace is squeezed on save so a label round-trips through its own chip token',
      spaced.label === '查 一下 指令' &&
        token === '@tool:`查 一下 指令`' &&
        Boolean(raw) && raw[0] === token && api.refLabel(raw[1]) === spaced.label,
      `${JSON.stringify(spaced.label)} ${token} ${raw && raw[1]}`
    )
    // Whitespace + every quote style: no quote style is free, so the label is
    // canonicalised to a form a `\S+` ref value can carry and still expand.
    const allQuotes = api.normalizeCommand({ label: `a\`b"c'd e`, prompt: 'P' })
    const allQuotesToken = api.chipToken(allQuotes.label)
    check(
      'a label with whitespace and all three quote styles still yields one \\S+ ref value',
      allQuotes.label === 'abcde' &&
        allQuotesToken === '@tool:abcde' &&
        !/\s/.test(allQuotesToken.slice('@tool:'.length)) &&
        api.refLabel(allQuotesToken.slice('@tool:'.length)) === allQuotes.label,
      `${JSON.stringify(allQuotes.label)} ${allQuotesToken}`
    )
  }
  const many = Array.from({ length: api.MAX_COMMANDS + 15 }, (_, index) => ({ label: `L${index}`, prompt: 'P' }))
  check('the list is capped at MAX_COMMANDS', api.readPrefsFrom({ commands: many }).commands.length === api.MAX_COMMANDS)
  const longRow = api.normalizeCommand({ label: 'x'.repeat(api.LABEL_MAX + 10), prompt: 'y'.repeat(api.PROMPT_MAX + 10) })
  check(
    'label and prompt are clamped to their maximum length',
    longRow.label.length === api.LABEL_MAX && longRow.prompt.length === api.PROMPT_MAX
  )
  check(
    'a stale category field in a stored record is ignored, never echoed back',
    JSON.stringify(api.normalizeCommand({ label: 'X', prompt: 'Y', category: '旧分组' })) ===
      JSON.stringify({ label: 'X', prompt: 'Y', color: 'neutral', skill: '' })
  )

  // Tint + stylesheet contract.
  check(
    'the palette is the Cursor composer mode set and old hue names map onto it',
    JSON.stringify(api.CHIP_COLOR_KEYS) ===
      JSON.stringify(['neutral', 'ask', 'plan', 'debug', 'spec', 'multitask', 'background']) &&
      api.normalizeCommand({ label: 'X', prompt: 'Y', color: 'amber' }).color === 'plan' &&
      api.normalizeCommand({ label: 'X', prompt: 'Y', color: 'pink' }).color === 'background' &&
      api.normalizeCommand({ label: 'X', prompt: 'Y', color: 'green' }).color === 'ask' &&
      api.normalizeCommand({ label: 'X', prompt: 'Y', color: 'neon' }).color === 'neutral'
  )
  check(
    'chip tints come from the palette and the stylesheet consumes them',
    api.chipStyle('ask')['--veneer-qc-bg'].includes('color-mix') &&
      api.chipStyle('green')['--veneer-qc-fg'].includes('var(--ui-text-primary)') &&
      api.chipStyle('nope')['--veneer-qc-bg'] === api.CHIP_COLORS.neutral.bg &&
      api.CSS.includes('[data-veneer-qc-chip] {') &&
      api.CSS.includes('background-color: var(--veneer-qc-bg);') &&
      !api.CSS.includes('!important')
  )
  check(
    'the panel sits outside the card: same-width wrapping lane (2, 3… rows), hover tooltip, rise-in animation, no category chrome',
    api.CSS.includes('[data-veneer-qc-panel] {') &&
      api.CSS.includes('width: 100%;') &&
      api.CSS.includes('animation: veneer-qc-in 140ms cubic-bezier(0.16, 1, 0.3, 1);') &&
      api.CSS.includes('@keyframes veneer-qc-in {') &&
      api.CSS.includes('transform: translateY(4px) scale(0.985);') &&
      api.CSS.includes('@media (prefers-reduced-motion: reduce) {') &&
      api.CSS.includes('[data-veneer-qc-lane] {') &&
      api.CSS.includes('flex-wrap: wrap;') &&
      api.CSS.includes('gap: 6px 8px;') &&
      !api.CSS.includes('overflow-x: auto') &&
      !api.CSS.includes('scrollbar-width: none') &&
      !api.CSS.includes('max-height') &&
      api.CSS.includes('[data-veneer-qc-chip]::after {') &&
      api.CSS.includes('content: attr(data-prompt);') &&
      !api.CSS.includes('data-veneer-qc-cat') &&
      !api.CSS.includes('data-veneer-qc-group')
  )

  // Register contract: style inject, button injection, observer, button/panel flow, teardown.
  const storageData = {}
  const pluginDisposers = []
  const registrations = []
  const ctx = {
    storage: {
      get: (key, fallback) => (key in storageData ? storageData[key] : fallback),
      set: (key, value) => {
        storageData[key] = value
      },
      remove: key => {
        delete storageData[key]
      }
    },
    i18n: { t: key => `T(${key})` },
    register: contribution => {
      const entry = { contribution, cancelled: false }
      registrations.push(entry)

      return () => {
        entry.cancelled = true
      }
    },
    onDispose: fn => pluginDisposers.push(fn)
  }

  api.plugin.register(ctx)

  check(
    'register injects the stylesheet into a stable <style id>',
    dom.styles.length === 1 && dom.styles[0].id === api.STYLE_ID && dom.styles[0].textContent === api.CSS
  )

  const injected = dom.nodes.find(node => 'data-veneer-qc-btn' in node.attrs)
  check(
    'register injects one bolt button right after the "+" attach trigger',
    dom.inserts.length === 1 && dom.inserts[0][0] === 'afterend' && dom.inserts[0][1] === injected && Boolean(injected)
  )
  if (!injected) {
    return
  }
  check(
    'the injected button carries the localized labels, the static icon and a click handler',
    injected.attrs['data-veneer-qc-btn'] === '' &&
      injected.attrs['aria-label'] === 'T(commands.menuLabel)' &&
      injected.attrs.title === 'T(commands.menuLabel)' &&
      injected.attrs['aria-expanded'] === 'false' &&
      injected.innerHTML === api.ICON &&
      (injected.listeners.click || []).length === 1
  )
  check(
    'the observer watches document.body for newly mounted chats',
    dom.observers.length === 1 &&
      dom.observers[0].observed?.target === documentStub.body &&
      dom.observers[0].observed?.options?.childList === true &&
      dom.observers[0].observed?.options?.subtree === true
  )
  api.scanComposers()
  check('a second scan does not insert a duplicate button', dom.inserts.length === 1)
  check(
    'register contributes one composer.middleware that expands @tool label refs to prompts and passes other drafts through',
    registrations.length === 1 &&
      registrations[0].contribution.id === `${api.ID}.expand` &&
      registrations[0].contribution.area === 'composer.middleware' &&
      typeof registrations[0].contribution.data?.handler === 'function' &&
      (() => {
        const { handler } = registrations[0].contribution.data
        const draft = { text: '先 @tool:执行 再 @tool:不存在' }
        const rewritten = handler(draft)
        const plain = { text: '普通消息' }
        const passThrough = handler(plain)

        return (
          rewritten && rewritten !== draft && rewritten.text === '先 执行 再 @tool:不存在' &&
          passThrough === plain &&
          api.expandTokens('@tool:继续') === '继续。' &&
          api.expandTokens('@tool:`继续`') === '继续。' &&
          api.expandTokens('@file:a.ts @tool:继续') === '@file:a.ts 继续。' &&
          api.expandTokens(null) === null
        )
      })()
  )

  // Panel flow: button click builds the panel in the dock's above-strip (outside
  // the card) → chips carry name + hover prompt → picking inserts + closes.
  injected.closest = selector => (selector === '[data-slot="composer-dock"]' ? dock : null)
  const findNode = (root, test, out = []) => {
    if (!root || typeof root !== 'object') {
      return out
    }

    if (Array.isArray(root)) {
      root.forEach(child => findNode(child, test, out))

      return out
    }

    if (test(root)) {
      out.push(root)
    }

    const kids = root.props && 'children' in root.props ? root.props.children : root.children
    findNode(kids, test, out)

    return out
  }
  const findAll = (node, test) => findNode(node, test)
  const panelNode = () => strip.children.find(child => api.PANEL_ATTR in child.attrs) || null
  const chipsIn = panel => findNode(panel, node => api.CHIP_ATTR in node.attrs)

  calls.focused = 'rt-1'
  check('closed panel renders nothing', panelNode() === null)

  api.savePrefs({
    commands: [
      { label: '运行它', prompt: '请执行这个方案', color: 'neutral' },
      { label: '查一下', prompt: '定位到出问题的位置', color: 'ask' },
      { label: '随手', prompt: '随便说两句', color: 'plan' }
    ]
  })
  injected.click()

  const panel = panelNode()
  check(
    'clicking the button opens the panel as the first child of the composer-above strip (outside the card)',
    Boolean(panel) && panel === strip.children[0] && panel.parentNode === strip && panel.attrs.role === 'region' &&
      panel.attrs['aria-label'] === 'T(commands.menuLabel)'
  )
  check(
    'the button marks itself open while the panel is up',
    'data-open' in injected.attrs && injected.attrs['aria-expanded'] === 'true'
  )
  const chips = panel ? chipsIn(panel) : []
  const laneNode = panel ? findNode(panel, node => 'data-veneer-qc-lane' in node.attrs)[0] : null
  const closeNode = panel ? findNode(panel, node => 'data-veneer-qc-close' in node.attrs)[0] : null
  check(
    'the panel lays the chips flat in a wrapping lane, with the close button on the right',
    Boolean(laneNode) &&
      panel.children[0] === laneNode && panel.children[1] === closeNode &&
      laneNode.children.length === 3 &&
      laneNode.children.every(child => api.CHIP_ATTR in child.attrs) &&
      !findNode(panel, node => node.attrs && ('data-veneer-qc-cat' in node.attrs || 'data-veneer-qc-group' in node.attrs)).length &&
      closeNode.textContent === 'T(commands.close)' &&
      (closeNode.listeners.click || []).length === 1
  )
  check(
    'chips show only the label; the prompt lives in data-prompt (the ::after hover tooltip)',
    chips.length === 3 &&
      chips.map(chip => chip.textContent).join(',') === '运行它,查一下,随手' &&
      chips.map(chip => chip.attrs['data-prompt']).join(',') === '请执行这个方案,定位到出问题的位置,随便说两句'
  )
  check(
    'chips are tinted from their palette colour through the inline --veneer-qc-* vars',
    chips[0].style.props['--veneer-qc-bg'] === api.CHIP_COLORS.neutral.bg &&
      chips[1].style.props['--veneer-qc-bg'] === api.CHIP_COLORS.ask.bg &&
      chips[2].style.props['--veneer-qc-bg'] === api.CHIP_COLORS.plan.bg
  )

  chips[0].click()
  await settle()
  check(
    'picking a command appends its @tool label chip token to the focused composer draft and closes the panel',
    calls.setDraft.length === 1 &&
      calls.getDraft[0] === 'rt-1' &&
      calls.setDraft[0][0] === 'rt-1' &&
      calls.setDraft[0][1] === '@tool:运行它 ' &&
      calls.notify.length === 0 &&
      panelNode() === null &&
      !('data-open' in injected.attrs) &&
      injected.attrs['aria-expanded'] === undefined
  )
  api.savePrefs({ commands: [{ label: '查 一下', prompt: '定位到出问题的位置', color: 'plan' }] })
  check(
    'a whitespace label is backtick-quoted so the ref pattern keeps it whole',
    api.chipToken('查 一下') === '@tool:`查 一下`' &&
      api.expandTokens('@tool:`查 一下`') === '定位到出问题的位置' &&
      api.expandTokens('@tool:查 一下') === '@tool:查 一下'
  )
  api.savePrefs({
    commands: [
      { label: 'A', prompt: 'pa', color: 'spec' },
      { label: 'B', prompt: 'pb', color: 'neutral' },
      { label: 'C', prompt: 'pc', color: 'debug' },
      { label: 'D', prompt: 'pd', color: 'ask' }
    ]
  })
  injected.click()
  const sortedChips = panelNode() ? chipsIn(panelNode()) : []
  check(
    'the panel groups chips by palette colour, keeping settings order inside one colour',
    sortedChips.map(chip => chip.textContent).join(',') === 'B,D,C,A' &&
      api.sortByColor([
        { label: 'x', color: 'background' },
        { label: 'y', color: 'nope' },
        { label: 'z', color: 'background' }
      ]).map(command => command.label).join(',') === 'y,x,z'
  )
  if (panelNode()) {
    const closeX = findNode(panelNode(), node => 'data-veneer-qc-close' in node.attrs)[0]
    if (closeX) closeX.click()
  }
  api.savePrefs({
    commands: [
      { label: '运行它', prompt: '请执行这个方案', color: 'neutral' },
      { label: '查一下', prompt: '定位到出问题的位置', color: 'ask' },
      { label: '随手', prompt: '随便说两句', color: 'plan' }
    ]
  })
  check(
    'the saved list expands its own @tool label ref to the prompt and leaves other refs and labels alone',
    api.expandTokens('@tool:运行它') === '请执行这个方案' &&
      api.expandTokens('@tool:`运行它`') === '请执行这个方案' &&
      api.expandTokens('@file:a.ts') === '@file:a.ts' &&
      api.expandTokens('@tool:不存在的指令') === '@tool:不存在的指令' &&
      api.expandTokens('a @tool:运行它 b @tool:随手') === 'a 请执行这个方案 b 随便说两句'
  )
  check(
    'an @tool ref written inside a fenced block or inline code stays literal',
    api.expandTokens('```\n@tool:运行它\n```') === '```\n@tool:运行它\n```' &&
      api.expandTokens('run `@tool:运行它` now') === 'run `@tool:运行它` now' &&
      api.expandTokens('```md\n@tool:运行它\n```\n@tool:运行它') === '```md\n@tool:运行它\n```\n请执行这个方案' &&
      // A closing fence is at least as long as its opening one; a shorter run
      // does NOT close the block (the ref after it stays literal code).
      api.expandTokens('````\n@tool:运行它\n`````\n@tool:运行它') === '````\n@tool:运行它\n`````\n请执行这个方案' &&
      api.expandTokens('~~~~\n@tool:运行它\n~~~~~~\n@tool:运行它') === '~~~~\n@tool:运行它\n~~~~~~\n请执行这个方案' &&
      api.expandTokens('```\n@tool:运行它\n````\n@tool:运行它') === '```\n@tool:运行它\n````\n请执行这个方案' &&
      api.expandTokens('````\n@tool:运行它\n```\n@tool:运行它') === '````\n@tool:运行它\n```\n@tool:运行它' &&
      api.expandTokens('前缀 @tool:运行它 与 `code` @tool:随手') === '前缀 请执行这个方案 与 `code` 随便说两句'
  )

  // Draft: a fresh composer has no runtime session id → targeted as 'new'.
  calls.focused = null
  injected.click()
  const draftPanel = panelNode()
  const draftChips = draftPanel ? chipsIn(draftPanel) : []
  check('a fresh draft opens its own panel', Boolean(draftPanel) && draftChips.length === 3)
  if (draftChips.length > 0) {
    draftChips[0].click()
  }
  await settle()
  check(
    'a fresh draft writes through the "new" address, keeping the trailing space after the token',
    calls.setDraft.length === 2 &&
      calls.getDraft[2] === 'new' &&
      calls.setDraft[1][0] === 'new' &&
      calls.setDraft[1][1] === '@tool:运行它 ' &&
      panelNode() === null
  )

  // An existing draft keeps its words: the token lands as its own last paragraph,
  // with a space after it so typing on cannot fuse into an unknown `/runfoo`.
  calls.draftText = '已有文本'
  injected.click()
  const appendChars = panelNode() ? chipsIn(panelNode()) : []
  appendChars[0].click()
  await settle()
  check(
    'a non-empty draft is preserved: the token is appended as a new paragraph with a trailing space',
    calls.setDraft.length === 3 && calls.setDraft[2][1] === '已有文本\n\n@tool:运行它 ',
    JSON.stringify(calls.setDraft[2])
  )
  calls.draftText = '结尾换行\n'
  injected.click()
  const newlineChars = panelNode() ? chipsIn(panelNode()) : []
  newlineChars[0].click()
  await settle()
  check(
    'a draft already ending in a newline gets no extra blank line',
    calls.setDraft.length === 4 && calls.setDraft[3][1] === '结尾换行\n@tool:运行它 ',
    JSON.stringify(calls.setDraft[3])
  )
  calls.draftText = null

  // A refused write reports the insert failure instead of pretending success.
  calls.setOk = false
  injected.click()
  const failingChars = panelNode() ? chipsIn(panelNode()) : []
  failingChars[0].click()
  await settle()
  check(
    'a refused setDraft surfaces the insert-failed notice',
    calls.notify.length === 1 && calls.notify[0].kind === 'error',
    JSON.stringify(calls.notify)
  )
  calls.notify.length = 0
  calls.setOk = true

  // Toggle: the same button opens and closes its panel.
  calls.focused = 'rt-1'
  injected.click()
  check('clicking the button opens the panel again', panelNode() !== null)
  injected.click()
  check(
    'clicking it again toggles the panel closed and clears the active mark',
    panelNode() === null && !('data-open' in injected.attrs) && injected.attrs['aria-expanded'] === undefined
  )

  // Close button dismisses the panel without inserting.
  injected.click()
  const closeButton = panelNode() ? findNode(panelNode(), node => 'data-veneer-qc-close' in node.attrs)[0] : null
  if (closeButton) {
    closeButton.click()
  }
  check(
    'the close button dismisses the panel without inserting',
    Boolean(closeButton) && panelNode() === null && calls.setDraft.length === 5
  )

  // Another composer's button moves the panel there (one panel at a time).
  const stripB = makeNode('div')
  const dockB = makeNode('div')
  dockB.querySelector = selector => (selector === '[data-slot="composer-above"]' ? stripB : null)
  injected.click()
  injected.closest = selector => (selector === '[data-slot="composer-dock"]' ? dockB : null)
  injected.click()
  check(
    'one panel at a time: opening from another composer moves it into that dock above-strip',
    panelNode() === null && stripB.children.length === 1 && api.PANEL_ATTR in stripB.children[0].attrs
  )
  injected.closest = selector => (selector === '[data-slot="composer-dock"]' ? dock : null)
  injected.click()
  check('switching back to the first composer moves the panel back', panelNode() !== null && stripB.children.length === 0)

  // Saving a new list re-renders the open panel in place.
  api.savePrefs({ commands: [{ label: '新指令', prompt: '新的提示词', color: 'spec' }] })
  const rebuilt = panelNode()
  check(
    'saving prefs re-renders an open panel with the new commands',
    Boolean(rebuilt) &&
      rebuilt === strip.children[0] &&
      chipsIn(rebuilt).length === 1 &&
      chipsIn(rebuilt)[0].textContent === '新指令' &&
      chipsIn(rebuilt)[0].attrs['data-prompt'] === '新的提示词'
  )

  // An empty command list renders the empty hint inside the same row.
  api.savePrefs({ commands: [] })
  const emptyPanel = panelNode()
  check(
    'an empty command list shows the empty hint inside the same lane',
    Boolean(emptyPanel) &&
      chipsIn(emptyPanel).length === 0 &&
      findNode(emptyPanel, node => 'data-veneer-qc-empty' in node.attrs)[0]?.textContent === 'T(commands.empty)'
  )

  // Save through the settings record path writes under the namespaced key.
  const saved = api.savePrefs({ commands: [{ label: ' 执行 ', prompt: ' 按方案执行 ' }] })
  check(
    'savePrefs writes normalized commands into the namespaced prefs record',
    JSON.stringify(storageData.prefs) ===
      JSON.stringify({ commands: [{ label: '执行', prompt: '按方案执行', color: 'neutral', skill: '' }], promptDefaults: 3 }) &&
      JSON.stringify(saved) === JSON.stringify(storageData.prefs)
  )
  check('savePrefs({}) keeps the stored commands instead of wiping them', api.savePrefs({}).commands.length === 1)

  check('the panel is open before disposal', panelNode() !== null)

  for (const dispose of pluginDisposers) {
    dispose()
  }
  check(
    'dispose disconnects the observer, removes the static button, closes the panel, drops the stylesheet and cancels the middleware',
    dom.observers[0].disconnected === true &&
      injected.removed === true &&
      dom.styles[0].removed === true &&
      registrations[0]?.cancelled === true &&
      panelNode() === null
  )

  // Settings page: rows start collapsed, 编辑 expands that row, 完成 collapses it.
  let settingsCells = []
  let settingsCursor = 0
  useStateImpl = initial => {
    const cell = settingsCursor++
    if (!(cell in settingsCells)) {
      settingsCells[cell] = typeof initial === 'function' ? initial() : initial
    }

    return [
      settingsCells[cell],
      next => {
        settingsCells[cell] = typeof next === 'function' ? next(settingsCells[cell]) : next
      }
    ]
  }
  const renderSettings = () => {
    settingsCursor = 0

    return api.SettingsPage()
  }
  const settingsButton = (tree, text) => findAll(tree, item => item.type === 'Button' && item.props?.children === text)

  api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })
  api.savePrefs({
    commands: [
      { label: '甲', prompt: '提示 A', color: 'ask' },
      { label: '乙', prompt: '提示 B', color: 'debug', skill: 'git-ops' }
    ]
  })
  settingsCells = []
  let settingsTree = renderSettings()
  check(
    'settings rows start collapsed to a single line with an edit button each',
    settingsButton(settingsTree, 'commands.settings.edit').length === 2 &&
      findAll(settingsTree, item => item.type === 'Textarea').length === 0 &&
      findAll(settingsTree, item => item.type === 'Input').length === 0 &&
      // A bound row carries its /skill next to the name.
      findAll(settingsTree, item => item.props?.children === '/git-ops').length === 1
  )
  settingsButton(settingsTree, 'commands.settings.edit')[0].props.onClick()
  settingsTree = renderSettings()
  const expandedSelects = findAll(settingsTree, item => item.type === 'Select')
  check(
    'clicking 编辑 expands only that row into the full editor (label, colour, skill, prompt)',
    findAll(settingsTree, item => item.type === 'Textarea').length === 1 &&
      findAll(settingsTree, item => item.type === 'Input').length === 1 &&
      findAll(settingsTree, item => item.type === 'Input')[0].props.value === '甲' &&
      expandedSelects.length === 2 &&
      expandedSelects[0].props.value === 'ask' &&
      expandedSelects[1].props.value === api.NO_SKILL &&
      settingsButton(settingsTree, 'commands.settings.done').length === 1 &&
      settingsButton(settingsTree, 'commands.settings.edit').length === 1
  )
  // The skill select offers "no skill" first, then the catalog's slash skills.
  const skillItems = findAll(expandedSelects[1], item => item.type === 'SelectItem')
  check(
    'the skill select lists 不使用技能 / 命令 plus every skill and bindable built-in command the catalog offers',
    skillItems.length === 7 &&
      skillItems[0].props.value === api.NO_SKILL &&
      skillItems.map(item => item.props.children).slice(1).join(',') ===
        '/docx,/git-ops,/bg,/btw,/plan,/refine' &&
      skillItems[1].props.value === 'docx' &&
      skillItems[2].props.value === 'git-ops' &&
      skillItems[3].props.value === 'bg' &&
      skillItems[4].props.value === 'btw' &&
      skillItems[5].props.value === 'plan' &&
      skillItems[6].props.value === 'refine'
  )
  // Picking a skill updates the draft row; picking "no skill" clears it.
  expandedSelects[1].props.onValueChange('docx')
  settingsTree = renderSettings()
  const boundSelect = findAll(settingsTree, item => item.type === 'Select')[1]
  check(
    'choosing a skill in the select sets the row\'s skill',
    boundSelect.props.value === 'docx',
    JSON.stringify(boundSelect.props.value)
  )
  boundSelect.props.onValueChange(api.NO_SKILL)
  settingsTree = renderSettings()
  check(
    'choosing 不使用技能 clears the bound skill',
    findAll(settingsTree, item => item.type === 'Select')[1].props.value === api.NO_SKILL
  )
  settingsButton(settingsTree, 'commands.settings.done')[0].props.onClick()
  settingsTree = renderSettings()
  check(
    'clicking 完成 collapses that row again',
    findAll(settingsTree, item => item.type === 'Textarea').length === 0 &&
      settingsButton(settingsTree, 'commands.settings.edit').length === 2
  )
  settingsButton(settingsTree, 'commands.settings.add')[0].props.onClick()
  settingsTree = renderSettings()
  check(
    'adding a command appends a blank row opened for editing',
    findAll(settingsTree, item => item.type === 'Textarea').length === 1 &&
      findAll(settingsTree, item => item.type === 'Input').length === 1 &&
      findAll(settingsTree, item => item.type === 'Input')[0].props.value === '' &&
      settingsButton(settingsTree, 'commands.settings.edit').length === 2
  )

  // 补齐默认: the shipped defaults the list lacks come in, user rows stay.
  api.savePrefs({
    commands: [
      { label: '甲', prompt: '提示 A', color: 'ask' },
      { label: '修复', prompt: '我的修复提示', color: 'debug', skill: 'systematic-debugging' },
      { label: '乙', prompt: '提示 B', color: 'debug', skill: 'git-ops' }
    ]
  })
  settingsCells = []
  settingsTree = renderSettings()
  check(
    'settings page offers a 补齐默认 button next to 保存 / 恢复默认',
    settingsButton(settingsTree, 'commands.button.fill').length === 1 &&
      settingsButton(settingsTree, 'commands.button.save').length === 1 &&
      settingsButton(settingsTree, 'commands.button.reset').length === 1
  )
  settingsButton(settingsTree, 'commands.button.fill')[0].props.onClick()
  const filled = api.readPrefsFrom(storageData.prefs).commands
  check(
    '补齐默认 adds the shipped defaults the list lacks, keeps a same-named row as edited, custom rows last',
    filled.length === 18 &&
      filled.map(command => command.label).join(',') ===
        api.PREF_DEFAULTS.commands.map(command => command.label).join(',') + ',甲,乙' &&
      filled.find(command => command.label === '修复').prompt === '我的修复提示' &&
      filled.some(command => command.label === '审查' && command.skill === 'review') &&
      filled.some(command => command.label === '确认问题' && !command.skill) &&
      filled.find(command => command.label === '乙').skill === 'git-ops'
  )

  // ── skill binding: coercion, catalog parse, hoist on send, tooltip ───────
  check(
    'the skill field is coerced: padding and leading slashes dropped, whitespace rejected, clamped',
    api.normalizeCommand({ label: 'A', prompt: 'p', skill: ' /git-ops ' }).skill === 'git-ops' &&
      api.normalizeCommand({ label: 'A', prompt: 'p', skill: 'git ops' }).skill === '' &&
      api.normalizeCommand({ label: 'A', prompt: 'p', skill: 'x'.repeat(api.SKILL_MAX + 5) }).skill.length ===
        api.SKILL_MAX &&
      api.normalizeCommand({ label: 'A', prompt: 'p' }).skill === ''
  )
  check(
    'a skill-only command survives (bare /skill invocation); a row with neither prompt nor skill is dropped',
    (() => {
      const bare = api.normalizeCommand({ label: 'B', prompt: '', skill: 'docx' })

      return (
        Boolean(bare) && bare.prompt === '' && bare.skill === 'docx' &&
        api.normalizeCommand({ label: 'C', prompt: '', skill: '' }) === null &&
        api.readPrefsFrom({
          promptDefaults: 3,
          commands: [{ label: 'D', prompt: '', skill: 'docx' }, { label: 'E', prompt: '', skill: '' }]
        }).commands.length === 1
      )
    })()
  )
  check(
    'parseSkillCatalog keeps catalog order, joins pair descriptions, and appends the bindable built-in commands it lists',
    (() => {
      const items = api.parseSkillCatalog(catalogPayload)

      return (
        items.length === 6 &&
        items[0].slug === 'docx' && items[0].description === 'Edit Word documents' && items[0].kind === 'skill' &&
        items[1].slug === 'git-ops' && items[1].description === 'Git operations' && items[1].kind === 'skill' &&
        items[2].slug === 'bg' && items[2].kind === 'command' &&
        items[3].slug === 'btw' && items[3].kind === 'command' &&
        items[4].slug === 'plan' && items[4].description === 'Write a markdown implementation plan' &&
        items[4].kind === 'command' &&
        items[5].slug === 'refine' && items[5].kind === 'command' &&
        // A bindable built-in is offered only when the catalog actually lists it
        // (this stub has no /init, /learn, /moa, /blueprint).
        !items.some(item => item.slug === 'init') &&
        api.parseSkillCatalog(null).length === 0 &&
        api.parseSkillCatalog({ skills: { '/x': {} } })[0].description === '' &&
        api.parseSkillCatalog({ pairs: [['/new', 'Start a new session']] }).length === 0 &&
        // The desktop's built-in /review is free-text (args_hint "[review instructions]"),
        // so a catalog listing it makes it bindable.
        api.parseSkillCatalog({ pairs: [['/review', 'Review the work just discussed']] })
          .map(item => `${item.slug}:${item.kind}`).join(',') === 'review:command'
      )
    })()
  )

  api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })
  api.savePrefs({
    commands: [
      { label: '提交', prompt: '提交并推送。', color: 'neutral', skill: 'git-ops' },
      { label: '改文档', prompt: '改一下。', color: 'plan', skill: 'docx' },
      { label: '裸技能', prompt: '', color: 'spec', skill: 'docx' },
      { label: '普通', prompt: '普通提示。', color: 'ask' }
    ]
  })
  check(
    'a bound command expands to its prompt with the skill hoisted in front (the backend reads it only at the head)',
    api.expandTokens('@tool:提交') === '/git-ops 提交并推送。' &&
      api.expandTokens('先说明\n\n@tool:提交 ') === '/git-ops 先说明\n\n提交并推送。 ' &&
      api.expandTokens('@tool:裸技能') === '/docx ' &&
      api.expandTokens('a @tool:普通 b') === 'a 普通提示。 b'
  )
  check(
    'several bound commands stack their skills in token order, each once, capped at the backend limit',
    api.expandTokens('做 @tool:提交 和 @tool:改文档') === '/git-ops /docx 做 提交并推送。 和 改一下。' &&
      api.expandTokens('@tool:提交 @tool:提交') === '/git-ops 提交并推送。 提交并推送。'
  )
  check(
    'a message that already opens with a slash command keeps it and gains no skill prefix',
    api.expandTokens('/new @tool:提交') === '/new 提交并推送。' &&
      api.expandTokens('/gap @tool:提交 清理') === '/gap 提交并推送。 清理'
  )
  check(
    'a bound skill the catalog no longer lists is skipped while the prompt still expands',
    (() => {
      api.$skills.set({ loaded: true, items: [{ slug: 'git-ops', description: '' }] })
      const out = api.expandTokens('@tool:改文档')
      api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })

      return out === '改一下。'
    })()
  )
  check(
    'before the first catalog answer a saved skill is used as saved (never dropped as unknown)',
    (() => {
      api.$skills.set({ loaded: false, items: [] })
      const unknown = api.skillUsable('anything-at-all')
      const out = api.expandTokens('@tool:提交')
      api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })

      return out === '/git-ops 提交并推送。' && unknown
    })()
  )
  check(
    'a ref inside code stays literal even when its command is skill-bound',
    api.expandTokens('```\n@tool:提交\n```') === '```\n@tool:提交\n```' &&
      api.expandTokens('run `@tool:提交`') === 'run `@tool:提交`'
  )
  check(
    'hoisted skills stop at the backend stacked-skill limit (5)',
    (() => {
      api.$skills.set({ loaded: false, items: [] })
      const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((slug, at) => ({
        label: `L${at}`,
        prompt: `p${at}.`,
        color: 'neutral',
        skill: slug
      }))
      api.savePrefs({ commands: six })
      const out = api.expandTokens(six.map(command => `@tool:${command.label}`).join(' '))
      api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })

      return out === '/a /b /c /d /e p0. p1. p2. p3. p4. p5.'
    })()
  )
  api.savePrefs({
    commands: [
      { label: '提交', prompt: '提交并推送。', color: 'neutral', skill: 'git-ops' },
      { label: '改文档', prompt: '改一下。', color: 'plan', skill: 'docx' },
      { label: '裸技能', prompt: '', color: 'spec', skill: 'docx' },
      { label: '普通', prompt: '普通提示。', color: 'ask' }
    ]
  })
  injected.click()
  const boundChips = panelNode() ? chipsIn(panelNode()) : []
  check(
    "a bound chip's hover tooltip leads with its /skill",
    boundChips.length === 4 &&
      boundChips.some(chip => chip.attrs['data-prompt'] === '/git-ops — 提交并推送。') &&
      boundChips.some(chip => chip.attrs['data-prompt'] === '/docx') &&
      boundChips.some(chip => chip.attrs['data-prompt'] === '普通提示。'),
    JSON.stringify(boundChips.map(chip => chip.attrs['data-prompt']))
  )
  api.closePanel()

  api.savePrefs({
    commands: [{ label: '计划', prompt: '先出一份实施计划，不要动代码。', color: 'plan', skill: 'plan' }]
  })
  check(
    'a built-in prompt command binding hoists like a skill, and is skipped when the catalog stops listing it',
    (() => {
      const withIt = api.expandTokens('@tool:计划')
      api.$skills.set({ loaded: true, items: api.parseSkillCatalog({ skills: {}, pairs: [['/docx', 'x']] }) })
      const without = api.expandTokens('@tool:计划')
      api.$skills.set({ loaded: true, items: api.parseSkillCatalog(catalogPayload) })

      return withIt === '/plan 先出一份实施计划，不要动代码。' && without === '先出一份实施计划，不要动代码。'
    })()
  )
}

// ── 2f-tabs. veneer tabs module: close-other-chat-tabs strip button ──────────
function tabsChecks() {
  console.log('\n[logic] veneer · tabs module (close-other-chat-tabs strip button)')

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'desktop', 'plugin.js'), 'utf8')
  const at = source.indexOf('// ── module: tabs')
  const nextAt = source.indexOf('\n// ── module: ', at + 1)
  const mod = at === -1 ? '' : source.slice(at, nextAt === -1 ? undefined : nextAt)

  check('tabs module present in the generated bundle', at !== -1 && mod.includes('function createTabsModule() {'))
  if (at === -1 || !mod.includes('function createTabsModule() {')) {
    return
  }

  // Lift the factory body into a harness whose `document` / `MutationObserver`
  // are the fakes below, exposing the pure helpers next to the module object.
  const fnStart = mod.indexOf('function createTabsModule() {')
  const openBrace = mod.indexOf('{', fnStart)
  const inner = mod.slice(openBrace + 1, mod.trimEnd().lastIndexOf('}'))
  const anchor = '\nreturn {\n  id: ID,'
  const anchorAt = inner.indexOf(anchor)

  check('tabs factory keeps the module-object return shape', anchorAt !== -1)
  if (anchorAt === -1) {
    return
  }

  const body = inner.replace(
    anchor,
    '\nconst __plugin = {\n  id: ID,'
  )
  const makeModule = (doc, Observer) =>
    new Function(
      'document',
      'MutationObserver',
      `${body}\n  return { plugin: __plugin, isActiveTab, isBusyTab, closeButtonFor, targetsIn, closeTargets, paint, translate, createButton, ID, STYLE_ID, BTN_ATTR, STRIP_SEL, TAB_SEL, CLOSE_SEL, STATUS_SEL, CLASSIC_DOT_SEL, SESSION_PREFIX, BUSY_STATES, MESSAGES, CSS, ICON }`
    )(doc, Observer)

  // ── tiny fake DOM: compound [attr] / [attr="value"] + one descendant combinator ──
  const matchCompound = (el, compound) => {
    let rest = compound
    const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest)

    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) {
        return false
      }

      rest = rest.slice(tagMatch[0].length)
    }

    while (rest.length) {
      const m = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest)

      if (!m) {
        return false
      }

      if (!el.hasAttribute(m[1])) {
        return false
      }

      if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) {
        return false
      }

      rest = rest.slice(m[0].length)
    }

    return true
  }
  const matchSelector = (el, sel) => {
    const parts = sel.trim().split(/\s+/)

    if (!matchCompound(el, parts[parts.length - 1])) {
      return false
    }

    let ancestor = el.parentNode

    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (ancestor && ancestor.nodeType === 1 && !matchCompound(ancestor, parts[i])) {
        ancestor = ancestor.parentNode
      }

      if (!ancestor || ancestor.nodeType !== 1) {
        return false
      }

      ancestor = ancestor.parentNode
    }

    return true
  }
  class FakeNode {
    constructor(tag) {
      this.nodeType = 1
      this.tagName = String(tag || 'div').toUpperCase()
      this.attributes = new Map()
      this.children = []
      this.parentNode = null
      this.listeners = new Map()
      this.title = ''
      this.textContent = ''
      this.innerHTML = ''
      this.style = {}
      this.disabled = false
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    hasAttribute(name) {
      return this.attributes.has(name)
    }
    removeAttribute(name) {
      this.attributes.delete(name)
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null
    }
    get isConnected() {
      let node = this

      while (node.parentNode) {
        node = node.parentNode
      }

      return node.tagName === 'HTML'
    }
    get nextElementSibling() {
      if (!this.parentNode) {
        return null
      }

      const list = this.parentNode.children
      const i = list.indexOf(this)

      return i === -1 || i + 1 >= list.length ? null : list[i + 1]
    }
    appendChild(child) {
      if (child.parentNode) {
        child.remove()
      }

      child.parentNode = this
      this.children.push(child)

      return child
    }
    /** DOM insertBefore(node, null) appends — the shipped code relies on that. */
    insertBefore(child, anchor) {
      if (child === anchor) {
        return child
      }

      if (child.parentNode) {
        child.remove()
      }

      child.parentNode = this

      if (anchor === null || anchor === undefined) {
        this.children.push(child)
      } else {
        const i = this.children.indexOf(anchor)

        if (i === -1) {
          throw new Error('insertBefore anchor is not a child of this node')
        }

        this.children.splice(i, 0, child)
      }

      return child
    }
    remove() {
      if (!this.parentNode) {
        return
      }

      const i = this.parentNode.children.indexOf(this)

      if (i !== -1) {
        this.parentNode.children.splice(i, 1)
      }

      this.parentNode = null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) {
        this.listeners.set(type, [])
      }

      this.listeners.get(type).push(fn)
    }
    click() {
      // Real DOM disabled buttons swallow activation clicks.
      if (this.disabled === true || this.hasAttribute('disabled')) {
        return
      }

      const event = { preventDefault() {}, stopPropagation() {} }

      for (const fn of this.listeners.get('click') || []) {
        fn(event)
      }
    }
    matches(sel) {
      return matchSelector(this, sel)
    }
    closest(sel) {
      let node = this

      while (node && node.nodeType === 1) {
        if (matchSelector(node, sel)) {
          return node
        }

        node = node.parentNode
      }

      return null
    }
    querySelectorAll(sel) {
      const out = []
      const visit = node => {
        for (const child of node.children) {
          if (matchSelector(child, sel)) {
            out.push(child)
          }

          visit(child)
        }
      }
      visit(this)

      return out
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null
    }
  }

  const makeDoc = () => {
    const root = new FakeNode('html')
    const head = new FakeNode('head')
    const bodyEl = new FakeNode('body')
    root.appendChild(head)
    root.appendChild(bodyEl)

    const doc = {
      documentElement: root,
      body: bodyEl,
      head,
      createElement: tag => new FakeNode(tag),
      getElementById: id => {
        const found = []
        const visit = node => {
          if (node.id === id) {
            found.push(node)
          }

          node.children.forEach(visit)
        }
        visit(root)

        return found[0] || null
      },
      querySelectorAll: sel => root.querySelectorAll(sel)
    }

    return { doc, root, head, bodyEl }
  }
  const makeObserverClass = () => {
    const list = []

    class FakeObserver {
      constructor(cb) {
        this.cb = cb
        this.connected = false
        this.options = null
        list.push(this)
      }
      observe(target, options) {
        this.connected = true
        this.target = target
        this.options = options
      }
      disconnect() {
        this.connected = false
      }
    }

    return { FakeObserver, list }
  }
  const makeTab = (opts) => {
    const tab = new FakeNode('div')

    tab.setAttribute('data-tree-tab', opts.paneId)
    tab.setAttribute('data-active', opts.active ? 'true' : 'false')

    if (opts.mark) {
      const lead = new FakeNode('span')

      lead.setAttribute('data-slot', 'session-status')
      lead.setAttribute('data-state', opts.mark)
      tab.appendChild(lead)
    }

    if (opts.dot) {
      const dot = new FakeNode('span')

      dot.setAttribute('role', 'status')

      if (opts.dotClass) {
        dot.setAttribute('class', opts.dotClass)
      }

      tab.appendChild(dot)
    }

    if (opts.botAvatar) {
      const avatar = new FakeNode('span')

      avatar.setAttribute('data-slot', 'chat-agent-tab-avatar')
      tab.appendChild(avatar)
    }

    if (opts.closeable !== false) {
      const wrap = new FakeNode('span')

      wrap.setAttribute('data-slot', 'pane-tab-close')
      const btn = new FakeNode('button')

      btn.closed = 0
      btn.addEventListener('click', () => {
        btn.closed += 1
      })
      wrap.appendChild(btn)
      tab.appendChild(wrap)
      tab.closeBtn = btn
    }

    return tab
  }
  const makeStrip = (...tabs) => {
    const strip = new FakeNode('div')

    strip.setAttribute('data-zone-tabstrip', 'group-main')
    tabs.forEach(tab => strip.appendChild(tab))

    return strip
  }
  const disposeRec = () => {
    const disposers = []

    return {
      disposers,
      ctx: {
        i18n: { t: key => key },
        onDispose: fn => disposers.push(fn)
      }
    }
  }

  // ── static contract ──────────────────────────────────────────────────────
  {
    const { doc } = makeDoc()
    const api = makeModule(doc, makeObserverClass().FakeObserver)

    check('tabs module id + style id are the stable names', api.ID === 'tabs' && api.STYLE_ID === 'veneer-tabs-css')
    check(
      'selectors anchor on core pane-tab DOM (strip, tree tab, close chip, status mark)',
      api.STRIP_SEL === '[data-zone-tabstrip]' &&
        api.TAB_SEL === '[data-tree-tab]' &&
        api.CLOSE_SEL === '[data-slot="pane-tab-close"] button' &&
        api.STATUS_SEL === '[data-slot="session-status"][data-state]' &&
        api.SESSION_PREFIX === 'session-tile:'
    )
    check(
      'busy states cover every live-turn dot state, not unread/draft/idle',
      ['working', 'stalled', 'background', 'delegating', 'needs-input'].every(s => api.BUSY_STATES.includes(s)) &&
        !api.BUSY_STATES.includes('unread') &&
        !api.BUSY_STATES.includes('draft') &&
        !api.BUSY_STATES.includes('idle')
    )
    check(
      'stylesheet keeps the button inside the drag region as no-drag and owns its glyph size',
      api.CSS.includes(`[${api.BTN_ATTR}]`) &&
        api.CSS.includes('-webkit-app-region: no-drag') &&
        api.CSS.includes('.8125rem')
    )
    check(
      'button is skinned from core chrome tokens: Portal chrome tile + glyph, Classic hover wash',
      api.CSS.includes(":root[data-shell='portal'] [data-veneer-tabs]") &&
        api.CSS.includes('var(--portal-surface-chrome)') &&
        api.CSS.includes('--portal-surface-chrome-hover') &&
        api.CSS.includes('--portal-chrome-glyph') &&
        api.CSS.includes('--portal-radius-control') &&
        api.CSS.includes('--ui-control-hover-background') &&
        api.CSS.includes('border-radius: 4px') &&
        api.CSS.includes('width: 1.75rem;')
    )
    check('icon is an inline svg literal', api.ICON.startsWith('<svg') && api.ICON.includes('viewBox'))
    const zh = leafPaths(api.MESSAGES.zh).sort()
    const en = leafPaths(api.MESSAGES.en).sort()

    check(
      'module copy exists in zh and en with the same leaf keys',
      JSON.stringify(zh) === JSON.stringify(en) &&
        ['closeOthers', 'closeOthersHint'].every(key => hasCopy(api.MESSAGES.zh, key) && hasCopy(api.MESSAGES.en, key)),
      `${zh.join(',')} / ${en.join(',')}`
    )
  }

  // ── pure helpers ─────────────────────────────────────────────────────────
  {
    const { doc } = makeDoc()
    const api = makeModule(doc, makeObserverClass().FakeObserver)

    check(
      'active detection reads data-active / aria-selected',
      api.isActiveTab(makeTab({ paneId: 'session-tile:a', active: true })) === true &&
        api.isActiveTab(makeTab({ paneId: 'session-tile:b', active: false })) === false &&
        api.isActiveTab({ getAttribute: name => (name === 'aria-selected' ? 'true' : null) }) === true
    )
    check(
      'portal live states count as busy; unread and idle do not',
      ['working', 'stalled', 'background', 'delegating', 'needs-input'].every(
        state => api.isBusyTab(makeTab({ paneId: 'session-tile:x', mark: state })) === true
      ) &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x', mark: 'unread' })) === false &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x', mark: 'idle' })) === false
    )
    check(
      'classic shell: role=status dot is busy unless it is the unread success dot',
      api.isBusyTab(makeTab({ paneId: 'session-tile:x', dot: true })) === true &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x', dot: true, dotClass: 'size-1.5 bg-(--ui-accent)' })) === true &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x', dot: true, dotClass: 'size-1.5 bg-(--ui-success)' })) === false &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x' })) === false
    )
    check(
      'canonical bot chat tabs carry no busy marker in the DOM and are skipped as busy',
      api.isBusyTab(makeTab({ paneId: 'session-tile:x', botAvatar: true })) === true &&
        api.isBusyTab(makeTab({ paneId: 'session-tile:x', botAvatar: true, dot: true, dotClass: 'size-1.5 bg-(--ui-success)' })) === false
    )

    const idle = makeTab({ paneId: 'session-tile:idle', active: false })
    const unread = makeTab({ paneId: 'session-tile:unread', active: false, mark: 'unread' })
    const busy = makeTab({ paneId: 'session-tile:busy', active: false, mark: 'working' })
    const active = makeTab({ paneId: 'session-tile:active', active: true })
    const workspace = makeTab({ paneId: 'workspace', active: true })
    const terminal = makeTab({ paneId: 'terminal:1', active: false })
    const strip = makeStrip(workspace, active, idle, unread, busy, terminal)
    const targets = api.targetsIn(strip)

    check(
      'candidate targets: non-active, non-busy conversation tiles only',
      targets.length === 2 && targets[0] === idle.closeBtn && targets[1] === unread.closeBtn,
      `count=${targets.length}`
    )
    check('a strip with no candidate yields no targets', api.targetsIn(makeStrip(workspace, active, busy)).length === 0)
    check(
      'candidate needs a close button (uncloseable / hide-only tabs are skipped)',
      api.targetsIn(makeStrip(makeTab({ paneId: 'session-tile:noclose', active: false, closeable: false }))).length === 0
    )
  }

  // ── register: button placement, click, re-place, disposal ────────────────
  {
    const { doc, head, bodyEl } = makeDoc()
    const { FakeObserver, list } = makeObserverClass()
    const strip = makeStrip(
      makeTab({ paneId: 'workspace', active: true }),
      makeTab({ paneId: 'session-tile:active', active: true }),
      makeTab({ paneId: 'session-tile:idle', active: false }),
      makeTab({ paneId: 'session-tile:busy', active: false, mark: 'needs-input' })
    )

    bodyEl.appendChild(strip)

    const api = makeModule(doc, FakeObserver)
    const { ctx, disposers } = disposeRec()

    api.plugin.register(ctx)

    const style = doc.getElementById(api.STYLE_ID)

    check('register injects its stylesheet once', Boolean(style) && style.textContent === api.CSS)
    const btn = strip.querySelector(`[${api.BTN_ATTR}]`)

    check('register appends the button as the strip traffic', Boolean(btn) && btn.parentNode === strip)
    check('the button is the strip last child (right of tabs and trailing glyphs)', strip.children[strip.children.length - 1] === btn)
    check(
      'button carries the localized label and a tooltip hint',
      Boolean(btn) &&
        btn.getAttribute('aria-label') === '关闭其他对话标签' &&
        btn.title === '关闭其他对话标签 — 正在运行或等待输入的标签会保留',
      `${btn?.getAttribute('aria-label')} | ${btn?.title}`
    )

    const observer = list[0]

    check(
      'observer filters to strip work: transcript mutations never paint, added strips do, Classic dot flips observed',
      Boolean(observer) &&
        observer.options?.attributes === true &&
        observer.options?.subtree === true &&
        observer.options?.childList === true &&
        JSON.stringify(observer.options?.attributeFilter) ===
          JSON.stringify(['data-active', 'data-state', 'role', 'class', 'aria-hidden', 'aria-selected'])
    )

    check(
      'mixed strip (idle + busy inactive tabs): the injected button is enabled',
      Boolean(btn) && btn.disabled === false && btn.getAttribute('aria-disabled') === null,
      `disabled=${btn?.disabled} aria-disabled=${btn?.getAttribute('aria-disabled')}`
    )

    // click: idle tile closed, busy tile and active tiles untouched
    btn?.click()

    const idleTab = strip.querySelectorAll('[data-tree-tab]').find(tab => tab.getAttribute('data-tree-tab') === 'session-tile:idle')
    const busyTab = strip.querySelectorAll('[data-tree-tab]').find(tab => tab.getAttribute('data-tree-tab') === 'session-tile:busy')
    const activeTab = strip.querySelectorAll('[data-tree-tab]').find(tab => tab.getAttribute('data-tree-tab') === 'session-tile:active')

    check(
      'click closes exactly the non-active, non-busy conversation tile',
      Boolean(idleTab && busyTab && activeTab) &&
        idleTab.closeBtn?.closed === 1 &&
        busyTab.closeBtn?.closed === 0 &&
        activeTab.closeBtn?.closed === 0,
      `idle=${idleTab?.closeBtn?.closed} busy=${busyTab?.closeBtn?.closed} active=${activeTab?.closeBtn?.closed}`
    )

    const otherStrip = makeStrip(
      makeTab({ paneId: 'session-tile:other-active', active: true }),
      makeTab({ paneId: 'session-tile:other-idle', active: false })
    )
    bodyEl.appendChild(otherStrip)
    api.paint()
    btn?.click()
    const otherIdle = otherStrip.querySelectorAll('[data-tree-tab]').find(tab => tab.getAttribute('data-tree-tab') === 'session-tile:other-idle')
    check(
      'click closes only the strip that owns the button',
      otherIdle?.closeBtn?.closed === 0,
      `other=${otherIdle?.closeBtn?.closed}`
    )

    // React inserting a sibling after ours must not strand the button mid-strip
    const sibling = new FakeNode('span')

    strip.appendChild(sibling)
    api.paint()

    const btnAfter = strip.querySelector(`[${api.BTN_ATTR}]`)

    check('paint moves the button back to the strip last child', Boolean(btnAfter) && btnAfter.nextElementSibling === null && strip.children[strip.children.length - 1] === btnAfter)

    // observer relevance filter: unrelated transcript mutation does nothing;
    // a newly mounted strip (added node containing one) triggers a paint
    {
      const other = makeDoc()
      const obs2 = makeObserverClass()
      const api2 = makeModule(other.doc, obs2.FakeObserver)
      const rec = disposeRec()

      api2.plugin.register(rec.ctx)
      const transcript = new FakeNode('div')

      other.bodyEl.appendChild(transcript)
      const stray = new FakeNode('span')

      transcript.appendChild(stray)
      obs2.list[0].cb([{ type: 'childList', target: transcript, addedNodes: [stray] }])
      check(
        'an unrelated transcript mutation creates no button',
        other.doc.querySelectorAll(`[${api2.BTN_ATTR}]`).length === 0
      )

      const addedStrip = makeStrip(
        makeTab({ paneId: 'workspace', active: true }),
        makeTab({ paneId: 'session-tile:later', active: false, mark: 'idle' })
      )

      other.bodyEl.appendChild(addedStrip)
      obs2.list[0].cb([{ type: 'childList', target: other.bodyEl, addedNodes: [addedStrip] }])
      check(
        'a newly mounted strip gets its button on the observer pass',
        Boolean(addedStrip.querySelector(`[${api2.BTN_ATTR}]`))
      )

      // The relevance filter must not be always-true: an unrelated transcript
      // record leaves a sibling appended after the button alone, while a state
      // attribute inside the strip repaints and pulls the button back to last.
      const stripBtn = addedStrip.querySelector(`[${api2.BTN_ATTR}]`)
      const tail = new FakeNode('span')

      addedStrip.appendChild(tail)
      obs2.list[0].cb([{ type: 'childList', target: transcript, addedNodes: [stray] }])
      check(
        'an unrelated transcript mutation does not re-place an existing button',
        Boolean(stripBtn) && stripBtn.nextElementSibling === tail && addedStrip.children[addedStrip.children.length - 1] === tail
      )

      const statusEl = addedStrip.querySelector('[data-slot="session-status"]')

      obs2.list[0].cb([{ type: 'attributes', attributeName: 'data-state', target: statusEl }])
      check(
        'a tab-status attribute inside the strip repaints and returns the button to the last child',
        Boolean(statusEl) &&
          Boolean(stripBtn) &&
          stripBtn.nextElementSibling === null &&
          addedStrip.children[addedStrip.children.length - 1] === stripBtn
      )
    }

    // disposal: button + style gone, observer disconnected
    for (const off of disposers) {
      off()
    }

    check(
      'dispose removes the button and the stylesheet and disconnects the observer',
      strip.querySelector(`[${api.BTN_ATTR}]`) === null &&
        doc.getElementById(api.STYLE_ID) === null &&
        observer.connected === false
    )
  }

  // ── Portal conversation bar: the strip is followed by core's own trailing chrome
  // ── (drag square + chat-bar tools), so the button rides the zone header ────
  {
    const { doc, root, bodyEl } = makeDoc()

    root.setAttribute('data-shell', 'portal')

    const header = new FakeNode('div')

    header.setAttribute('data-panel-header', '')
    const tools = new FakeNode('div')

    tools.setAttribute('data-slot', 'portal-chat-bar-tools')
    const strip = makeStrip(
      makeTab({ paneId: 'workspace', active: true }),
      makeTab({ paneId: 'session-tile:active', active: true }),
      makeTab({ paneId: 'session-tile:idle', active: false })
    )
    const drag = new FakeNode('div')

    drag.setAttribute('data-window-drag-handle', 'portal')
    header.appendChild(strip)
    header.appendChild(drag)
    header.appendChild(tools)
    bodyEl.appendChild(header)

    const obs = makeObserverClass()
    const api = makeModule(doc, obs.FakeObserver)

    api.plugin.register(disposeRec().ctx)

    const btn = header.querySelector(`[${api.BTN_ATTR}]`)

    check(
      'portal: the action rides the zone header instead of the strip it closes',
      Boolean(btn) && btn.parentNode === header && strip.querySelector(`[${api.BTN_ATTR}]`) === null
    )
    check(
      'portal: the button sits in front of the right-hand button row, right after the drag square',
      Boolean(btn) &&
        header.children.indexOf(btn) === header.children.indexOf(tools) - 1 &&
        header.children[header.children.indexOf(btn) - 1] === drag
    )

    btn?.click()
    const idleTab = strip.querySelectorAll('[data-tree-tab]').find(tab => tab.getAttribute('data-tree-tab') === 'session-tile:idle')

    check(
      'portal: the header-hosted button still closes only its own strip idle tab',
      Boolean(idleTab) && idleTab.closeBtn?.closed === 1,
      `idle=${idleTab?.closeBtn?.closed}`
    )

    // A header mutation (React appending a tool) repaints, and the order guard
    // returns the button to the slot in front of the right-hand row.
    const extra = new FakeNode('button')

    header.appendChild(extra)
    obs.list[0].cb([{ type: 'childList', target: header, addedNodes: [extra] }])

    check(
      'portal: a header mutation repaints and returns the button to its slot',
      Boolean(btn) &&
        header.children.indexOf(btn) === header.children.indexOf(tools) - 1 &&
        btn.nextElementSibling === tools
    )

    // The strip unmounts while the header stays: the orphan must not linger.
    strip.remove()
    api.paint()
    check(
      'portal: a button whose strip unmounted is swept off the header',
      header.querySelector(`[${api.BTN_ATTR}]`) === null
    )
  }

  // ── Classic / no shell marker: the strip ends the header, the button stays in it
  {
    const { doc, bodyEl } = makeDoc()
    const header = new FakeNode('div')

    header.setAttribute('data-panel-header', '')
    const strip = makeStrip(
      makeTab({ paneId: 'workspace', active: true }),
      makeTab({ paneId: 'session-tile:idle', active: false })
    )
    const drag = new FakeNode('div')

    drag.setAttribute('data-window-drag-handle', '')
    header.appendChild(strip)
    header.appendChild(drag)
    bodyEl.appendChild(header)

    const api = makeModule(doc, makeObserverClass().FakeObserver)

    api.plugin.register(disposeRec().ctx)
    const btn = strip.querySelector(`[${api.BTN_ATTR}]`)

    check(
      'classic: the button stays the strip last child, never the header end',
      Boolean(btn) && btn.parentNode === strip && header.children[header.children.length - 1] === drag
    )
  }

  // ── Portal, no drag square in the header (a split pane / narrow header):
  // ── the button still lands right in front of the right-hand button row ───
  {
    const { doc, root, bodyEl } = makeDoc()

    root.setAttribute('data-shell', 'portal')

    const header = new FakeNode('div')

    header.setAttribute('data-panel-header', '')
    const tools = new FakeNode('div')

    tools.setAttribute('data-slot', 'portal-chat-bar-tools')
    const strip = makeStrip(
      makeTab({ paneId: 'workspace', active: true }),
      makeTab({ paneId: 'session-tile:idle', active: false })
    )

    header.appendChild(strip)
    header.appendChild(tools)
    bodyEl.appendChild(header)

    const api = makeModule(doc, makeObserverClass().FakeObserver)

    api.plugin.register(disposeRec().ctx)
    const btn = header.querySelector(`[${api.BTN_ATTR}]`)

    check(
      'portal without a drag square: the button still sits immediately before the right-hand row',
      Boolean(btn) && btn.parentNode === header && btn.nextElementSibling === tools
    )
  }

  // button appears while any inactive conversation tab exists (greyed out while
  // every one of them is busy), and a click closes only the free ones
  // ── nothing to close: no button; all-busy strip: greyed-out button ────────
  {
    const { doc, bodyEl } = makeDoc()
    const obs = makeObserverClass()
    const strip = makeStrip(
      makeTab({ paneId: 'workspace', active: true }),
      makeTab({ paneId: 'session-tile:busy', active: false, mark: 'working' })
    )

    bodyEl.appendChild(strip)
    const api = makeModule(doc, obs.FakeObserver)

    api.plugin.register(disposeRec().ctx)
    const disabledBtn = strip.querySelector(`[${api.BTN_ATTR}]`)

    check(
      'an all-busy strip still shows the button, greyed out (disabled + aria-disabled)',
      Boolean(disabledBtn) && disabledBtn.disabled === true && disabledBtn.getAttribute('aria-disabled') === 'true'
    )
    disabledBtn?.click()
    check(
      'clicking the disabled button closes nothing',
      Boolean(disabledBtn) &&
        disabledBtn.disabled === true &&
        strip.querySelectorAll('[data-tree-tab]').every(tab => !tab.closeBtn || tab.closeBtn.closed === 0)
    )

    // once the busy tab goes idle, the same button (same node) becomes enabled
    strip.querySelectorAll('[data-tree-tab]')[1]?.querySelector('[data-slot="session-status"]')?.setAttribute('data-state', 'idle')
    api.paint()
    const enabledBtn = strip.querySelector(`[${api.BTN_ATTR}]`)

    check(
      'the button turns enabled once an inactive tab is free again',
      Boolean(enabledBtn) &&
        enabledBtn === disabledBtn &&
        enabledBtn.disabled === false &&
        enabledBtn.getAttribute('aria-disabled') === null
    )
  }

  {
    const { doc, bodyEl } = makeDoc()
    const strip = makeStrip(makeTab({ paneId: 'workspace', active: true }))

    bodyEl.appendChild(strip)
    const api = makeModule(doc, makeObserverClass().FakeObserver)

    api.plugin.register(disposeRec().ctx)
    check('a strip with no inactive conversation tab shows no button', strip.querySelector(`[${api.BTN_ATTR}]`) === null)
  }
}

// ── 2f-newchat. veneer newchat module: sidebar New Chat instant feedback ─────
function newchatChecks() {
  console.log('\n[logic] veneer · newchat module (sidebar New Chat feedback + ghost tab)')

  const source = fs.readFileSync(path.join(REPO, 'veneer', 'desktop', 'plugin.js'), 'utf8')
  const at = source.indexOf('// ── module: newchat')
  const end = source.indexOf('\n// ── module: ', at + 1)
  const mod = at !== -1 && end !== -1 ? source.slice(at, end) : ''

  check('newchat module present in the generated bundle', at !== -1 && mod.includes('function createNewChatModule() {'))
  if (at === -1 || end === -1 || !mod.includes('function createNewChatModule() {')) {
    return
  }

  const fnStart = mod.indexOf('function createNewChatModule() {')
  const openBrace = mod.indexOf('{', fnStart)
  const inner = mod.slice(openBrace + 1, mod.trimEnd().lastIndexOf('}'))
  const anchor = '\nreturn {\n  id: ID,'
  const anchorAt = inner.indexOf(anchor)

  check('newchat factory keeps the module-object return shape', anchorAt !== -1)
  if (anchorAt === -1) {
    return
  }

  const body = inner.replace(anchor, '\nconst __plugin = {\n  id: ID,')
  const makeModule = (doc, Observer, win) =>
    new Function(
      'document',
      'MutationObserver',
      'window',
      `${body}\n  return { plugin: __plugin, CSS, LIMIT_MS, PRESS_MS, PENDING_ATTR, GHOST_ATTR, SPIN_ATTR, LABEL_ATTR, WAIT_ATTR, PILL_ATTR, STYLE_ID, MESSAGES }`
    )(doc, Observer, win)

  // ── tiny fake DOM: tag + .class + [attr] / [attr="value"] + descendant combinator ──
  const matchCompound = (el, compound) => {
    let rest = compound
    const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest)

    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) {
        return false
      }

      rest = rest.slice(tagMatch[0].length)
    }

    while (rest.length) {
      const cls = /^\.([\w-]+)/.exec(rest)

      if (cls) {
        if (!String(el.className || '').split(/\s+/).includes(cls[1])) {
          return false
        }

        rest = rest.slice(cls[0].length)

        continue
      }

      const m = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest)

      if (!m) {
        return false
      }

      if (!el.hasAttribute(m[1])) {
        return false
      }

      if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) {
        return false
      }

      rest = rest.slice(m[0].length)
    }

    return true
  }
  const matchSelector = (el, sel) => {
    const parts = sel.trim().split(/\s+/)

    if (!matchCompound(el, parts[parts.length - 1])) {
      return false
    }

    let ancestor = el.parentNode

    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (ancestor && ancestor.nodeType === 1 && !matchCompound(ancestor, parts[i])) {
        ancestor = ancestor.parentNode
      }

      if (!ancestor || ancestor.nodeType !== 1) {
        return false
      }

      ancestor = ancestor.parentNode
    }

    return true
  }
  class FakeNode {
    constructor(tag) {
      this.nodeType = 1
      this.tagName = String(tag || 'div').toUpperCase()
      this.attributes = new Map()
      this.children = []
      this.parentNode = null
      this.className = ''
      this.textContent = ''
      this.id = ''
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    hasAttribute(name) {
      return this.attributes.has(name)
    }
    removeAttribute(name) {
      this.attributes.delete(name)
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null
    }
    get isConnected() {
      let node = this

      while (node.parentNode) {
        node = node.parentNode
      }

      return node.tagName === 'HTML'
    }
    appendChild(child) {
      if (child.parentNode) {
        child.remove()
      }

      child.parentNode = this
      this.children.push(child)

      return child
    }
    remove() {
      if (!this.parentNode) {
        return
      }

      const i = this.parentNode.children.indexOf(this)

      if (i !== -1) {
        this.parentNode.children.splice(i, 1)
      }

      this.parentNode = null
    }
    matches(sel) {
      return matchSelector(this, sel)
    }
    closest(sel) {
      let node = this

      while (node && node.nodeType === 1) {
        if (matchSelector(node, sel)) {
          return node
        }

        node = node.parentNode
      }

      return null
    }
    querySelectorAll(sel) {
      const out = []
      const visit = node => {
        for (const child of node.children) {
          if (matchSelector(child, sel)) {
            out.push(child)
          }

          visit(child)
        }
      }
      visit(this)

      return out
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null
    }
  }

  const makeDoc = () => {
    const root = new FakeNode('html')

    // The newchat module is portal-only: it ignores every entry outside data-shell='portal'.
    root.setAttribute('data-shell', 'portal')
    const head = new FakeNode('head')
    const bodyEl = new FakeNode('body')
    root.appendChild(head)
    root.appendChild(bodyEl)

    const doc = {
      documentElement: root,
      body: bodyEl,
      head,
      createElement: tag => new FakeNode(tag),
      getElementById: id => {
        const found = []
        const visit = node => {
          if (node.id === id) {
            found.push(node)
          }

          node.children.forEach(visit)
        }
        visit(root)

        return found[0] || null
      },
      querySelectorAll: sel => root.querySelectorAll(sel),
      querySelector: sel => root.querySelector(sel)
    }

    return { doc, root, head, bodyEl }
  }
  const makeObserverClass = () => {
    const list = []

    class FakeObserver {
      constructor(cb) {
        this.cb = cb
        this.target = null
        this.options = null
        this.disconnected = false
        list.push(this)
      }
      observe(target, options) {
        this.target = target
        this.options = options
      }
      disconnect() {
        this.disconnected = true
      }
    }

    return { FakeObserver, list }
  }
  /** The portal sidebar row + a workspace chat strip (`[data-zone-tabstrip]` → tablist). */
  const makeUi = bodyEl => {
    const btn = new FakeNode('button')

    btn.className = 'portal-new-session-main'
    const label = new FakeNode('span')

    label.className = 'portal-new-session-label'
    btn.appendChild(label)
    bodyEl.appendChild(btn)

    const strip = new FakeNode('div')

    strip.setAttribute('data-zone-tabstrip', 'group-main')
    const list = new FakeNode('div')

    list.setAttribute('role', 'tablist')
    const ws = new FakeNode('div')

    ws.setAttribute('data-tree-tab', 'workspace')
    ws.setAttribute('data-active', 'true')
    list.appendChild(ws)
    const plus = new FakeNode('span')

    plus.className = 'strip-plus'
    const plusBtn = new FakeNode('button')

    plusBtn.className = 'strip-new-tab'
    plus.appendChild(plusBtn)
    list.appendChild(plus)
    strip.appendChild(list)
    bodyEl.appendChild(strip)

    return { btn, label, strip, list, ws, plus, plusBtn }
  }
  /** One chat column: a tree-group zone owning its own strip (+) and chat surface. */
  const makeColumn = (bodyEl, { id, anchor, pane, unfocused = false }) => {
    const zone = new FakeNode('div')

    zone.setAttribute('data-tree-group', id)
    zone.setAttribute('data-zone-pane', pane)
    const strip = new FakeNode('div')

    strip.setAttribute('data-zone-tabstrip', id)
    const list = new FakeNode('div')

    list.setAttribute('role', 'tablist')
    const tab = new FakeNode('div')

    tab.setAttribute('data-tree-tab', pane)
    tab.setAttribute('data-active', 'true')
    list.appendChild(tab)
    const wrap = new FakeNode('span')
    const plusBtn = new FakeNode('button')

    wrap.appendChild(plusBtn)
    list.appendChild(wrap)
    strip.appendChild(list)
    zone.appendChild(strip)
    const host = new FakeNode('div')
    const surface = new FakeNode('div')

    surface.setAttribute('data-chat-surface', '')
    surface.setAttribute('data-session-anchor', anchor)

    if (unfocused) {
      surface.setAttribute('data-chat-unfocused', '')
    }

    host.appendChild(surface)
    zone.appendChild(host)
    bodyEl.appendChild(zone)

    return { zone, strip, list, tab, plusBtn, surface, host }
  }
  const makeCtx = () => {
    const listeners = []
    const timers = new Map()
    const disposers = []
    let seq = 0

    return {
      ctx: {
        i18n: { t: key => (key === 'newchat.ghost' ? 'i18n:ghost' : key === 'newchat.waiting' ? 'i18n:waiting' : key) },
        onDispose: fn => {
          disposers.push(fn)
        },
        addEventListener: (target, type, fn, options) => {
          listeners.push({ target, type, fn, options })

          return () => {
            const i = listeners.findIndex(l => l.type === type && l.fn === fn)

            if (i !== -1) {
              listeners.splice(i, 1)
            }
          }
        },
        setTimeout: (fn, ms) => {
          const id = (seq += 1)

          timers.set(id, { fn, ms })

          return () => {
            timers.delete(id)
          }
        }
      },
      listeners,
      timers,
      disposers,
      fire: (type, event) => {
        for (const l of [...listeners]) {
          if (l.type === type) {
            l.fn(event)
          }
        }
      },
      runTimer: ms => {
        for (const [id, timer] of [...timers]) {
          if (timer.ms === ms) {
            timers.delete(id)
            timer.fn()

            return true
          }
        }

        return false
      }
    }
  }

  /** A click event whose swallow probes record what the module did to it. */
  const eventFor = target => {
    const ev = { button: 0, target, defaultPrevented: false, stopped: false, immediate: false }

    ev.preventDefault = () => {
      ev.defaultPrevented = true
    }
    ev.stopPropagation = () => {
      ev.stopped = true
    }
    ev.stopImmediatePropagation = () => {
      ev.immediate = true
    }

    return ev
  }

  // ── tab path: press → spinner, click → ghost + cover, real tab → swap ──
  {
    const { doc, head, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)

    const style = head.children.find(el => el.id === api.STYLE_ID)

    check('register injects the module stylesheet into head', Boolean(style) && style.textContent === api.CSS)
    check(
      'stylesheet carries the row spinner, ghost tab, veil, pill, keyframes and motion-off rules',
      api.CSS.includes(`[${api.PENDING_ATTR}]::after`) &&
        api.CSS.includes(`[${api.GHOST_ATTR}]`) &&
        api.CSS.includes(`[${api.WAIT_ATTR}]`) &&
        api.CSS.includes(`[data-active='true']:not([data-veneer-nc-front])`) &&
        api.CSS.includes(`.portal-session-row[data-veneer-nc-row][aria-current='page']`) &&
        api.CSS.includes(`[data-chat-surface][data-veneer-nc-cover]::before`) &&
        api.CSS.includes(`[data-chat-surface][data-veneer-nc-cover]::after`) &&
        api.CSS.includes(`[${api.PILL_ATTR}]`) &&
        api.CSS.includes('@keyframes veneer-nc-spin') &&
        api.CSS.includes('@keyframes veneer-nc-veil') &&
        api.CSS.includes('prefers-reduced-motion: reduce') &&
        api.CSS.includes('data-renderer-animations-paused')
    )
    check(
      'observer watches childList on the document',
      list.length === 1 &&
        list[0]?.target === doc.documentElement &&
        list[0]?.options?.subtree === true &&
        list[0]?.options?.childList === true
    )
    check(
      'document capture listeners are registered for pointerdown/click/pointerup/pointercancel',
      ['pointerdown', 'click', 'pointerup', 'pointercancel'].every(type =>
        h.listeners.some(l => l.type === type && l.target === doc && l.options === true)
      )
    )
    check(
      'documented constants are the pinned 8000 ms cap and 1500 ms leash',
      api.LIMIT_MS === 8000 && api.PRESS_MS === 1500
    )

    h.fire('pointerdown', { target: ui.label, button: 0 })
    check('pointerdown on the row marks it pending', ui.btn.hasAttribute(api.PENDING_ATTR))

    const outside = new FakeNode('div')

    bodyEl.appendChild(outside)
    h.fire('pointerup', { target: outside })
    check('a press released off the row drops the pending mark', !ui.btn.hasAttribute(api.PENDING_ATTR))
    check('a press released off the row leaves no pending timer', h.timers.size === 0)

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('pointerup', { target: ui.label })
    check('a press released on the row keeps the pending mark for the click', ui.btn.hasAttribute(api.PENDING_ATTR))

    h.fire('click', { target: ui.label })
    check(
      'the click arms the cap timer, not the leash',
      h.timers.size === 1 && [...h.timers.values()].map(t => t.ms).join(',') === String(api.LIMIT_MS)
    )
    const ghost = ui.list.querySelector(`[${api.GHOST_ATTR}]`)

    check('the click immediately adds the ghost tab', Boolean(ghost))
    check(
      'the click marks the window waiting so the old tab and sidebar row lose the selected look',
      doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )
    check(
      'the ghost is the last child of the chat tablist',
      Boolean(ghost) && ui.list.children[ui.list.children.length - 1] === ghost
    )
    check(
      'the ghost reads as a draft tab: spinner, placeholder label, aria-hidden',
      Boolean(ghost) &&
        Boolean(ghost.querySelector(`[${api.SPIN_ATTR}]`)) &&
        ghost.querySelector(`[${api.LABEL_ATTR}]`)?.textContent === 'i18n:ghost' &&
        ghost.getAttribute('aria-hidden') === 'true'
    )
    const pill = bodyEl.querySelector(`[${api.PILL_ATTR}]`)

    check(
      'the click veils the chat root and puts the waiting pill on <body>, not in the strip',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        Boolean(pill) &&
        pill.parentNode === bodyEl &&
        pill.getAttribute('aria-hidden') === 'true' &&
        pill.textContent === 'i18n:waiting' &&
        ui.list.querySelectorAll(`[${api.PILL_ATTR}]`).length === 0
    )
    check(
      'the ghost copy in every bundled core locale equals core Portal draft placeholder; waiting is carried in every locale',
      Object.entries({
        zh: '无标题对话',
        en: 'Untitled chat',
        'zh-hant': '未命名對話',
        ja: '無題のチャット',
        ar: 'محادثة بلا عنوان',
        ru: 'Чат без названия',
        fr: 'Discussion sans titre',
        de: 'Unbenannter Chat',
        es: 'Chat sin título'
      }).every(([locale, copy]) => api.MESSAGES[locale]?.ghost === copy) &&
        api.MESSAGES.zh.waiting === '正在打开新对话…' &&
        api.MESSAGES.en.waiting === 'Opening new chat…' &&
        api.MESSAGES['zh-hant'].waiting === '正在開啟新對話…'
    )

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:new-1')
    ui.list.appendChild(realTab)
    list[0]?.cb()
    check(
      'the real session-tile tab removes the ghost and the pending mark',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && !ui.btn.hasAttribute(api.PENDING_ATTR)
    )
    check(
      'the real tab also lifts the veil and drops the waiting pill',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) && bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null
    )
    check('every pending timer is cancelled once the tab lands', h.timers.size === 0)

    const rawQsa = doc.querySelectorAll
    const rawQs = doc.querySelector
    let queries = 0

    doc.querySelectorAll = sel => {
      queries += 1

      return rawQsa(sel)
    }
    doc.querySelector = sel => {
      queries += 1

      return rawQs(sel)
    }
    list[0]?.cb()
    doc.querySelectorAll = rawQsa
    doc.querySelector = rawQs
    check('idle observer callbacks run no DOM query', queries === 0)
  }

  // ── draft path: a route flip to '/' clears the ghost ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn })
    check('draft-path setup: the ghost is up before the route flips', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    win.location.hash = '#/'
    list[0]?.cb()
    check(
      'a draft-route switch clears the ghost and the pending mark',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && !ui.btn.hasAttribute(api.PENDING_ATTR)
    )
    check(
      'the draft-route switch lifts the veil and drops the waiting pill',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) && bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null
    )
    check('the draft-route clear cancels the cap timer', h.timers.size === 0)
  }

  // ── a click already on a draft route: unmodified = local reset, ⌘-click = tab ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn })
    check(
      'an unmodified click on an already-draft route stands down at once',
      !ui.btn.hasAttribute(api.PENDING_ATTR) && ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && h.timers.size === 0
    )

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn, metaKey: true })
    check('a ⌘-click from the draft route still stacks: the ghost shows', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    const tile = new FakeNode('div')

    tile.setAttribute('data-tree-tab', 'session-tile:tab-1')
    ui.list.appendChild(tile)
    list[0]?.cb()
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn, ctrlKey: true })
    check('a ⌃-click from the draft route also stacks the ghost', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))
  }

  // ── another agent's "+" on a draft route still waits: owner switch is not a local reset ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const reviewer = new FakeNode('button')

    reviewer.className = 'portal-agent-new'
    reviewer.setAttribute('aria-label', 'New chat: reviewer')
    bodyEl.appendChild(reviewer)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: reviewer, button: 0 })
    h.fire('click', eventFor(reviewer))
    check(
      'an agent-card "+" on the draft route still paints the ghost and cover',
      reviewer.hasAttribute(api.PENDING_ATTR) &&
        Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        h.timers.size === 1
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── other entries: project "+", empty-project row, tab-strip "+" + repeat-click swallow ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const project = new FakeNode('button')

    project.className = 'portal-project-action-btn portal-project-new'
    bodyEl.appendChild(project)
    const emptyNew = new FakeNode('button')

    emptyNew.className = 'portal-project-empty-new'
    bodyEl.appendChild(emptyNew)
    const h = makeCtx()

    api.plugin.register(h.ctx)

    // project row "+"
    h.fire('pointerdown', { target: project, button: 0 })
    check('pointerdown on a project "+" marks that button pending', project.hasAttribute(api.PENDING_ATTR))
    h.fire('pointerup', { target: project })
    h.fire('click', { target: project })
    check(
      'the project "+" click arms the cap timer',
      h.timers.size === 1 && [...h.timers.values()].map(t => t.ms).join(',') === String(api.LIMIT_MS)
    )

    check(
      'the project "+" shows the ghost and veil on the click',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const tile = new FakeNode('div')

    tile.setAttribute('data-tree-tab', 'session-tile:proj-1')
    ui.list.appendChild(tile)
    list[0]?.cb()
    check(
      'the project "+" real tab clears the ghost, veil and pending mark',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !project.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null
    )

    // a repeat click on the same project "+" while its create is pending is swallowed
    h.fire('pointerdown', { target: project, button: 0 })
    const firstClick = eventFor(project)

    h.fire('click', firstClick)
    const repeatClick = eventFor(project)

    h.fire('click', repeatClick)
    check(
      'a repeat click on the pending project "+" is swallowed before core sees it',
      firstClick.defaultPrevented !== true &&
        repeatClick.defaultPrevented === true &&
        repeatClick.stopped === true &&
        repeatClick.immediate === true &&
        h.timers.size === 1
    )

    // a click on a different project "+" is not swallowed (other project, other entry)
    const otherProject = new FakeNode('button')

    otherProject.className = 'portal-project-action-btn portal-project-new'
    bodyEl.appendChild(otherProject)
    const otherClick = eventFor(otherProject)

    h.fire('click', otherClick)
    check(
      'a click on a different project "+" is not swallowed',
      otherClick.defaultPrevented !== true &&
        otherClick.stopped !== true &&
        !otherProject.hasAttribute(api.PENDING_ATTR)
    )
    check('the pending project "+" keeps its mark after the foreign click', project.hasAttribute(api.PENDING_ATTR))

    const tile2 = new FakeNode('div')

    tile2.setAttribute('data-tree-tab', 'session-tile:proj-2')
    ui.list.appendChild(tile2)
    list[0]?.cb()

    // empty-project New chat row
    h.fire('pointerdown', { target: emptyNew, button: 0 })
    h.fire('click', eventFor(emptyNew))
    check(
      'the empty-project New chat row is a New chat entry (pending mark + timers)',
      emptyNew.hasAttribute(api.PENDING_ATTR) && h.timers.size === 1
    )
    h.runTimer(api.LIMIT_MS)
    check(
      'the cap clears the empty-project pending state',
      !emptyNew.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0
    )

    // tab-strip "+" (structural match: button in a span directly under the tablist)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    check('pointerdown on the tab-strip "+" marks it pending', ui.plusBtn.hasAttribute(api.PENDING_ATTR))
    h.fire('pointerup', { target: ui.plusBtn })
    const stripClick = eventFor(ui.plusBtn)

    h.fire('click', stripClick)
    check(
      'the tab-strip "+" click arms the cap timer',
      stripClick.defaultPrevented !== true &&
        h.timers.size === 1 &&
        [...h.timers.values()].map(t => t.ms).join(',') === String(api.LIMIT_MS)
    )

    check(
      'the tab-strip "+" shows the ghost and veil on the click',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const stripRepeat = eventFor(ui.plusBtn)

    h.fire('click', stripRepeat)
    check(
      'a repeat click on the pending tab-strip "+" is swallowed',
      stripRepeat.defaultPrevented === true &&
        stripRepeat.stopped === true &&
        stripRepeat.immediate === true &&
        h.timers.size === 1
    )

    const stripTile = new FakeNode('div')

    stripTile.setAttribute('data-tree-tab', 'session-tile:strip-1')
    ui.list.appendChild(stripTile)
    list[0]?.cb()
    check(
      'the tab-strip "+" real tab clears the ghost and pending mark',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && !ui.plusBtn.hasAttribute(api.PENDING_ATTR)
    )

    // the strip "+" stacks even from a draft route: it must NOT stand down at click
    win.location.hash = '#/'
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'a tab-strip "+" click on the draft route still arms its timers (no stand-down)',
      ui.plusBtn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 1
    )
    h.runTimer(api.LIMIT_MS)
    check(
      'the cap clears the draft-route strip "+" pending state',
      !ui.plusBtn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0
    )
  }

  // ── failed create: an error toast (role=alert) drops the pending state at once ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check(
      'failure setup: pending with ghost, veil and pill',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`))
    )

    const alert = new FakeNode('div')

    alert.setAttribute('role', 'alert')
    alert.setAttribute('data-sonner-toast', '')
    bodyEl.appendChild(alert)
    list[0]?.cb()
    check(
      'a new error toast drops the pending state, ghost, veil and pill at once',
      !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        h.timers.size === 0
    )

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    const retry = eventFor(ui.btn)

    h.fire('click', retry)
    check(
      'a retry click after the failure is not swallowed and re-arms the timers',
      retry.defaultPrevented !== true && ui.btn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 1
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── re-render remount: the pending entry is re-found by identity, not by first selector match ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const other = new FakeNode('button')

    other.className = 'portal-project-action-btn portal-project-new'
    other.setAttribute('aria-label', '在 Other 中新建对话')
    bodyEl.appendChild(other)
    const pending = new FakeNode('button')

    pending.className = 'portal-project-action-btn portal-project-new'
    pending.setAttribute('aria-label', '在 Target 中新建对话')
    bodyEl.appendChild(pending)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: pending, button: 0 })
    h.fire('click', eventFor(pending))

    pending.remove()
    const reborn = new FakeNode('button')

    reborn.className = 'portal-project-action-btn portal-project-new'
    reborn.setAttribute('aria-label', '在 Target 中新建对话')
    bodyEl.appendChild(reborn)
    list[0]?.cb()
    check(
      'a remounted project "+" is re-found by its identity, not the first matching selector',
      reborn.hasAttribute(api.PENDING_ATTR) && !other.hasAttribute(api.PENDING_ATTR)
    )

    const otherClick = eventFor(other)

    h.fire('click', otherClick)
    check(
      'after the remount a click on the other project "+" is still not swallowed',
      otherClick.defaultPrevented !== true && otherClick.stopped !== true && !other.hasAttribute(api.PENDING_ATTR)
    )
    check('after the remount the pending mark stays on the matching project "+"', reborn.hasAttribute(api.PENDING_ATTR))

    const rebornRepeat = eventFor(reborn)

    h.fire('click', rebornRepeat)
    check(
      'after the remount a repeat click on the same project "+" is still swallowed',
      rebornRepeat.defaultPrevented === true && rebornRepeat.stopped === true && rebornRepeat.immediate === true
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── an unclicked arm on entry A must not hijack a later click on entry B ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const project = new FakeNode('button')

    project.className = 'portal-project-action-btn portal-project-new'
    project.setAttribute('aria-label', '在 B 中新建对话')
    bodyEl.appendChild(project)
    const h = makeCtx()

    api.plugin.register(h.ctx)

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    check('stale-arm setup: the sidebar row is armed', ui.btn.hasAttribute(api.PENDING_ATTR))
    h.fire('pointerup', { target: project })
    check(
      'releasing the press over another New chat entry drops the aborted arm',
      !ui.btn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0
    )

    // drag-off press on the row, then a fresh press+click on the project "+"
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('pointerup', { target: project })
    h.fire('pointerdown', { target: project, button: 0 })
    check(
      'a fresh press on another entry while the old arm is unclicked arms that entry',
      project.hasAttribute(api.PENDING_ATTR) && !ui.btn.hasAttribute(api.PENDING_ATTR)
    )
    h.fire('pointerup', { target: project })
    const clickB = eventFor(project)

    h.fire('click', clickB)
    check(
      'the click on the second entry is tracked under its own identity and timers',
      clickB.defaultPrevented !== true && project.hasAttribute(api.PENDING_ATTR) && h.timers.size === 1
    )
    const repeatB = eventFor(project)

    h.fire('click', repeatB)
    check(
      'a repeat click on the second entry while its create is pending is swallowed',
      repeatB.defaultPrevented === true && repeatB.stopped === true && repeatB.immediate === true
    )

    const tile = new FakeNode('div')

    tile.setAttribute('data-tree-tab', 'session-tile:b-1')
    ui.list.appendChild(tile)
    list[0]?.cb()
    check(
      'the second entry arrival clears the pending state',
      !project.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0 && ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null
    )
  }

  // ── a span-wrapped tab under the tablist is never taken for the strip "+" ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const wrappedTab = new FakeNode('span')

    wrappedTab.setAttribute('data-tree-tab', 'session-tile:wrapped')
    const wrappedBtn = new FakeNode('button')

    wrappedTab.appendChild(wrappedBtn)
    ui.list.appendChild(wrappedTab)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))

    // the strip "+" is replaced by a re-render; the wrapped tab stays first
    ui.plusBtn.remove()
    const freshWrap = new FakeNode('span')

    freshWrap.className = 'strip-plus'
    const freshPlus = new FakeNode('button')

    freshPlus.className = 'strip-new-tab'
    freshWrap.appendChild(freshPlus)
    ui.list.appendChild(freshWrap)
    list[0]?.cb()
    check(
      'the remounted strip "+" is re-found and the span-wrapped tab is skipped',
      freshPlus.hasAttribute(api.PENDING_ATTR) && !wrappedBtn.hasAttribute(api.PENDING_ATTR)
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── arrival via the chat column's active pane (portal data-zone-pane) ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const zone = new FakeNode('div')

    zone.setAttribute('data-tree-group', 'grp-main')
    zone.setAttribute('data-zone-pane', 'workspace')
    zone.appendChild(ui.strip)
    bodyEl.appendChild(zone)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    check(
      'observer watches shell, pane, keep-alive, session-anchor and switching attributes',
      Array.isArray(list[0]?.options?.attributeFilter) &&
        list[0].options.attributeFilter.includes('data-shell') &&
        list[0].options.attributeFilter.includes('data-zone-pane') &&
        list[0].options.attributeFilter.includes('data-pane-hidden') &&
        list[0].options.attributeFilter.includes('data-session-anchor') &&
        list[0].options.attributeFilter.includes('data-session-switching')
    )
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('pane-switch setup: the ghost is up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    // a new session opens with no new [data-tree-tab] node (compact strip): the
    // chat column's active pane still changes
    zone.setAttribute('data-zone-pane', 'session-tile:compact-1')
    list[0]?.cb()
    check(
      'a chat-column active pane switch clears the ghost, veil and pending state without a new data-tree-tab node',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        h.timers.size === 0
    )
  }

  // ── strip "+" on an untitled draft tab: core fronts it, no ghost/veil, drops on the click ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)

    // the active tab is a draft tile showing the Portal draft placeholder
    ui.ws.setAttribute('data-active', 'false')
    const draftTab = new FakeNode('div')

    draftTab.setAttribute('data-tree-tab', 'session-tile:draft-1')
    draftTab.setAttribute('data-active', 'true')
    const draftLabel = new FakeNode('span')

    draftLabel.setAttribute('data-slot', 'pane-tab-label')
    draftLabel.textContent = 'i18n:ghost'
    draftTab.appendChild(draftLabel)
    ui.list.appendChild(draftTab)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'a strip "+" on an active untitled draft tab drops on the click: no ghost, no veil, no pending state',
      !ui.plusBtn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0 &&
        ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null
    )

    // the same on the main draft route: workspace tab labelled with the placeholder
    const { doc: doc2, bodyEl: bodyEl2 } = makeDoc()
    const win2 = { location: { hash: '#/', pathname: '' } }
    const api2 = makeModule(doc2, FakeObserver, win2)
    const ui2 = makeUi(bodyEl2)
    const wsLabel = new FakeNode('span')

    wsLabel.setAttribute('data-slot', 'pane-tab-label')
    wsLabel.textContent = 'i18n:ghost'
    ui2.ws.appendChild(wsLabel)
    const h2 = makeCtx()

    api2.plugin.register(h2.ctx)
    h2.fire('pointerdown', { target: ui2.plusBtn, button: 0 })
    h2.fire('click', eventFor(ui2.plusBtn))
    check(
      'a strip "+" on a blank main draft (route "/") also drops on the click without a ghost or veil',
      !ui2.plusBtn.hasAttribute(api2.PENDING_ATTR) &&
        h2.timers.size === 0 &&
        ui2.list.querySelector(`[${api2.GHOST_ATTR}]`) === null &&
        !doc2.documentElement.hasAttribute(api2.WAIT_ATTR)
    )
  }

  // ── a draft with typed text keeps the ghost (core creates a real tab then) ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const wsLabel = new FakeNode('span')

    wsLabel.setAttribute('data-slot', 'pane-tab-label')
    wsLabel.textContent = '我的草稿'
    ui.ws.appendChild(wsLabel)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'a titled draft keeps the strip "+" feedback: ghost and veil still show',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const tile = new FakeNode('div')

    tile.setAttribute('data-tree-tab', 'session-tile:draft-2')
    ui.list.appendChild(tile)
    list[0]?.cb()
    check(
      'the titled draft create lands and clears the ghost',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && h.timers.size === 0
    )
  }

  // ── HashRouter can flip to '/' with no DOM mutation: hashchange still clears ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('draft-route hash setup: the click already painted the ghost', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    // HashRouter writes the hash before React commits, and no observed DOM
    // mutation reported it.
    win.location.hash = '#/'
    h.fire('hashchange', {})

    check(
      'a hashchange onto "/" clears the ghost, veil, pill and pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── a replaced error toast (old one dismissed, new one shown) still resets ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const oldAlert = new FakeNode('div')

    oldAlert.setAttribute('role', 'alert')
    oldAlert.setAttribute('data-sonner-toast', '')
    bodyEl.appendChild(oldAlert)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('replaced-alert setup: the ghost is up with one pre-existing alert', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    // unchanged pre-existing alert: not a failure signal
    list[0]?.cb()
    check(
      'an alert that was already up at the click does not clear the pending state',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        ui.btn.hasAttribute(api.PENDING_ATTR) &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    oldAlert.remove()
    const freshAlert = new FakeNode('div')

    freshAlert.setAttribute('role', 'alert')
    freshAlert.setAttribute('data-sonner-toast', '')
    bodyEl.appendChild(freshAlert)
    list[0]?.cb()
    check(
      'a replaced error toast (old dismissed, new shown; count unchanged) still clears the pending state',
      !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── a Browser (preview-tile) tab's "+" mints another Browser tab, not a new chat ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)

    ui.ws.setAttribute('data-active', 'false')
    const previewTab = new FakeNode('div')

    previewTab.setAttribute('data-tree-tab', 'preview-tile:p1')
    previewTab.setAttribute('data-active', 'true')
    ui.list.appendChild(previewTab)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    check('a Browser preview tab active: its "+" press is not marked pending', !ui.plusBtn.hasAttribute(api.PENDING_ATTR))

    const click = eventFor(ui.plusBtn)

    h.fire('click', click)
    check(
      'a Browser preview-tile strip "+" is not a New-chat entry: no timers, not swallowed',
      h.timers.size === 0 && click.defaultPrevented !== true && click.stopped !== true
    )
  }

  // ── waiting cover: opaque (old transcript hidden), blocks clicks and makes the covered chats inert ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const surface = new FakeNode('div')

    surface.setAttribute('data-chat-surface', '')
    surface.setAttribute('data-session-anchor', 'workspace')
    bodyEl.appendChild(surface)
    // a surface core already made inert must keep its own inert after reset
    const coreInert = new FakeNode('div')

    coreInert.setAttribute('data-chat-surface', '')
    coreInert.setAttribute('inert', '')
    bodyEl.appendChild(coreInert)
    const h = makeCtx()

    api.plugin.register(h.ctx)

    const cssLines = api.CSS.split('\n')
    const normalizedCss = api.CSS
      .replace(/\[\s*([\w-]+)\s*(?:=\s*(?:""|''))?\s*\]/g, '[$1]')
      .replace(/\]\s+::/g, ']::')
    const waitRules = []

    for (let i = 0; i < cssLines.length; i += 1) {
      const selector = cssLines[i].trim()

      if (!selector.includes(`[${api.WAIT_ATTR}]`) || !selector.endsWith('{')) {
        continue
      }

      const decls = {}
      let parseError = false
      let j = i + 1

      for (; j < cssLines.length && cssLines[j].trim() !== '}'; j += 1) {
        const line = cssLines[j].trim()

        if (!line) {
          continue
        }

        const match = /^([\w-]+)\s*:\s*(.+?);?$/.exec(line)

        if (!match) {
          parseError = true

          continue
        }

        decls[match[1]] = match[2]
      }

      waitRules.push({ decls, parseError, selector })
      i = j
    }

    const coverRule = waitRules.find(rule => rule.selector.includes('::before')) || null
    const spinRule = waitRules.find(rule => rule.selector.includes('[data-chat-surface][data-veneer-nc-cover]::after')) || null
    const canonicalCoverSelector = `:root[data-shell='portal'][${api.WAIT_ATTR}] [data-chat-surface][data-veneer-nc-cover]::before {`
    const canonicalSpinSelector = `:root[data-shell='portal'][${api.WAIT_ATTR}] [data-chat-surface][data-veneer-nc-cover]::after {`
    const expectedCoverDecls = {
      content: '""',
      position: 'absolute',
      inset: '0',
      'z-index': '40',
      'pointer-events': 'auto',
      'background-color': 'var(--portal-surface-stage, var(--ui-chat-surface-background))'
    }
    const expectedCoverKeys = Object.keys(expectedCoverDecls).sort()

    check(
      'the waiting-cover rule exists with the canonical scoped selector and its declarations are exactly the opaque cover set (no unparsed line, shorthand or extra property)',
      Boolean(coverRule) &&
        coverRule.selector === canonicalCoverSelector &&
        !coverRule.parseError &&
        normalizedCss.split('[data-chat-surface][data-veneer-nc-cover]::before').length - 1 === 1 &&
        JSON.stringify(Object.keys(coverRule.decls).sort()) === JSON.stringify(expectedCoverKeys) &&
        expectedCoverKeys.every(key => coverRule.decls[key] === expectedCoverDecls[key])
    )
    check(
      'the waiting cover also paints a centred loading spinner',
      Boolean(spinRule) &&
        spinRule.selector === canonicalSpinSelector &&
        !spinRule.parseError &&
        spinRule.decls.animation === 'veneer-nc-spin 0.7s linear infinite'
    )

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check(
      'cover setup: the veil attribute and the waiting pill are both up',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) && Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`))
    )
    check(
      'the waiting cover makes the covered chat surface inert',
      surface.hasAttribute('inert') && surface.getAttribute('inert') === ''
    )

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:inert-1')
    ui.list.appendChild(realTab)
    list[0]?.cb()
    check(
      'a new tab alone does not lift the cover while the previous chat surface is still visible',
      surface.hasAttribute('inert') && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    surface.setAttribute('data-session-anchor', 'session-tile:inert-1')
    list[0]?.cb()
    check(
      'landing the real tab clears the module-owned inert and leaves a core-owned inert alone',
      !surface.hasAttribute('inert') &&
        coreInert.hasAttribute('inert') &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── navigating away (opening another chat or a page) ends the pending state ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('navigation setup: the ghost and cover are up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    win.location.hash = '#/sess-2'
    list[0]?.cb()
    check(
      'opening another chat while a new chat is pending clears the ghost, cover, pill and pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        h.timers.size === 0
    )
  }

  // HashRouter pushState fires no DOM mutation the observer sees: hashchange
  // (or the per-frame route watch) must still drop the pending presentation.
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('hashchange setup: the ghost is up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    win.location.hash = '#/sess-2'
    h.fire('hashchange', {})
    check(
      'a hashchange with no DOM mutation still clears the ghost, cover, pill and pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        h.timers.size === 0
    )
  }

  // ── pathname / search count as navigation too (locationKey is not hash-only) ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '/session/sess-1', search: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('search-navigation setup: the ghost is up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    win.location.search = '?profile=reviewer'
    list[0]?.cb()
    check(
      'a search change alone (same hash) counts as navigation and clears the pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── ja locale: the draft placeholder is Japanese and the active tab may use aria-selected ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)

    ui.ws.setAttribute('data-active', 'false')
    const draftTab = new FakeNode('div')

    draftTab.setAttribute('data-tree-tab', 'session-tile:draft-ja')
    draftTab.setAttribute('aria-selected', 'true')
    const draftLabel = new FakeNode('span')

    draftLabel.setAttribute('data-slot', 'pane-tab-label')
    draftLabel.textContent = api.MESSAGES.ja.ghost
    draftTab.appendChild(draftLabel)
    ui.list.appendChild(draftTab)
    const h = makeCtx()

    h.ctx.i18n = { t: key => (key === 'newchat.ghost' ? api.MESSAGES.ja.ghost : key) }
    api.plugin.register(h.ctx)
    check('the ja draft placeholder bundle carries core ja copy', api.MESSAGES.ja?.ghost === '無題のチャット')
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'a ja-locale untitled draft tab (aria-selected active) still front-drops on the click: no ghost or cover',
      !ui.plusBtn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0 &&
        ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )
  }

  // ── an INACTIVE draft tab does not make the active real tab a draft ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const draftTab = new FakeNode('div')

    draftTab.setAttribute('data-tree-tab', 'session-tile:draft-idle')
    const draftLabel = new FakeNode('span')

    draftLabel.setAttribute('data-slot', 'pane-tab-label')
    draftLabel.textContent = 'i18n:ghost'
    draftTab.appendChild(draftLabel)
    ui.list.appendChild(draftTab)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'an inactive draft tab beside an active non-draft tab keeps the strip "+" feedback (ghost and cover show)',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── a non-chat zone's data-zone-pane change is not an arrival ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const sideZone = new FakeNode('div')

    sideZone.setAttribute('data-tree-group', 'grp-side')
    sideZone.setAttribute('data-zone-pane', 'files')
    bodyEl.appendChild(sideZone)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))

    sideZone.setAttribute('data-zone-pane', 'terminal')
    list[0]?.cb()
    check(
      'a non-chat zone pane switch (files to terminal) leaves the pending state alone',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        ui.btn.hasAttribute(api.PENDING_ATTR) &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:after-side')
    ui.list.appendChild(realTab)
    list[0]?.cb()
    check(
      'the real tab still clears the pending state after the ignored side-zone change',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && h.timers.size === 0
    )
  }

  // ── pathname alone counts as navigation (the pathname branch of locationKey) ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '/session/sess-1', search: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))

    win.location.pathname = '/settings'
    list[0]?.cb()
    check(
      'a pathname change alone (same hash and search) counts as navigation and clears the pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── a chat surface mounted AFTER the click becomes inert on the next observer pass ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))

    const lateSurface = new FakeNode('div')

    lateSurface.setAttribute('data-chat-surface', '')
    bodyEl.appendChild(lateSurface)
    list[0]?.cb()
    check(
      'a chat surface mounted after the click becomes inert on the observer pass (ensureWaiting re-runs while pending)',
      lateSurface.hasAttribute('inert') && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )
    h.runTimer(api.LIMIT_MS)
    check('cap cleanup clears the late surface inert too', !lateSurface.hasAttribute('inert'))
  }

  // ── silent tab adoption must not uncover the previous chat ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const surface = new FakeNode('div')

    surface.setAttribute('data-chat-surface', '')
    surface.setAttribute('data-session-anchor', 'workspace')
    bodyEl.appendChild(surface)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check(
      'silent-adopt setup: the click already covered the current chat',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:silent-1')
    ui.list.appendChild(realTab)
    list[0]?.cb()
    check(
      'a silently adopted tab drops the ghost but keeps the cover while the old surface is still visible',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        realTab.hasAttribute('data-veneer-nc-front') &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`)) &&
        ui.btn.hasAttribute(api.PENDING_ATTR)
    )

    surface.setAttribute('data-session-switching', 'true')
    surface.setAttribute('data-session-anchor', 'session-tile:silent-1')
    list[0]?.cb()
    check(
      'the new surface still switching keeps the loading cover up',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) && Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`))
    )

    surface.removeAttribute('data-session-switching')
    list[0]?.cb()
    check(
      'the cover lifts once the new chat surface is visible and no longer switching',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        !realTab.hasAttribute('data-veneer-nc-front') &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── old pane hidden, new pane not mounted yet: keep covering ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const host = new FakeNode('div')
    const surface = new FakeNode('div')

    host.appendChild(surface)
    surface.setAttribute('data-chat-surface', '')
    surface.setAttribute('data-session-anchor', 'workspace')
    bodyEl.appendChild(host)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:gap-1')
    ui.list.appendChild(realTab)
    host.setAttribute('data-pane-hidden', '')
    list[0]?.cb()
    check(
      'hiding the old pane before the new surface mounts keeps the loading cover',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) && Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`))
    )

    const next = new FakeNode('div')

    next.setAttribute('data-chat-surface', '')
    next.setAttribute('data-session-anchor', 'session-tile:gap-1')
    bodyEl.appendChild(next)
    list[0]?.cb()
    check(
      'the cover lifts when the new chat surface mounts visible',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) && h.timers.size === 0
    )
  }

  // ── another agent's New chat remounts the current surface / rewrites the profile URL ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-fronter', pathname: '', search: '?profile=fronter' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const surface = new FakeNode('div')

    surface.setAttribute('data-chat-surface', '')
    surface.setAttribute('data-session-anchor', 'session-tile:fronter-draft')
    bodyEl.appendChild(surface)
    ui.ws.setAttribute('data-active', 'false')
    const draftTab = new FakeNode('div')

    draftTab.setAttribute('data-tree-tab', 'session-tile:fronter-draft')
    draftTab.setAttribute('data-active', 'true')
    ui.list.appendChild(draftTab)
    const reviewer = new FakeNode('button')

    reviewer.className = 'portal-agent-new'
    reviewer.setAttribute('aria-label', 'New chat: reviewer')
    bodyEl.appendChild(reviewer)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: reviewer, button: 0 })
    h.fire('click', eventFor(reviewer))
    check(
      'cross-agent setup: reviewer "+" already selected the loading new chat',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    surface.remove()
    const remounted = new FakeNode('div')

    remounted.setAttribute('data-chat-surface', '')
    remounted.setAttribute('data-session-anchor', 'session-tile:fronter-draft')
    bodyEl.appendChild(remounted)
    win.location.search = '?profile=reviewer'
    win.location.hash = '#/?profile=reviewer'
    list[0]?.cb()
    h.fire('hashchange', {})
    check(
      'a profile switch that remounts the same chat and rewrites the URL keeps the cover and selected ghost',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        reviewer.hasAttribute(api.PENDING_ATTR)
    )

    const reviewerTab = new FakeNode('div')

    reviewerTab.setAttribute('data-tree-tab', 'session-tile:reviewer-draft')
    ui.list.appendChild(reviewerTab)
    draftTab.setAttribute('data-active', 'false')
    reviewerTab.setAttribute('data-active', 'true')
    remounted.setAttribute('data-session-anchor', 'session-tile:reviewer-draft')
    list[0]?.cb()
    check(
      'the cover lifts only after the reviewer draft is the visible chat',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        !reviewer.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── the chat-zone gate via a session-tile strip (no workspace tab, no chat surface yet) ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const tileZone = new FakeNode('div')

    tileZone.setAttribute('data-tree-group', 'grp-tile')
    tileZone.setAttribute('data-zone-pane', 'session-tile:old')
    const tileTab = new FakeNode('div')

    tileTab.setAttribute('data-tree-tab', 'session-tile:old')
    tileZone.appendChild(tileTab)
    bodyEl.appendChild(tileZone)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    check('session-tile zone setup: the ghost is up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    tileZone.setAttribute('data-zone-pane', 'session-tile:new')
    list[0]?.cb()
    check(
      'a zone that is a chat column only through its session-tile tab counts: its pane switch clears the pending state',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && h.timers.size === 0
    )
  }

  // ── a keep-alive pane host (data-tree-group + data-pane-host) is not a chat zone ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const paneHost = new FakeNode('div')

    paneHost.setAttribute('data-tree-group', 'grp-host')
    paneHost.setAttribute('data-pane-host', 'session-tile:t1')
    paneHost.setAttribute('data-zone-pane', 'session-tile:a')
    const hostTab = new FakeNode('div')

    hostTab.setAttribute('data-tree-tab', 'session-tile:t1')
    paneHost.appendChild(hostTab)
    bodyEl.appendChild(paneHost)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))

    paneHost.setAttribute('data-zone-pane', 'session-tile:b')
    list[0]?.cb()
    check(
      'a keep-alive pane host data-zone-pane change is ignored (left pending, ghost and cover stay)',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )

    const realTab = new FakeNode('div')

    realTab.setAttribute('data-tree-tab', 'session-tile:after-host')
    ui.list.appendChild(realTab)
    list[0]?.cb()
    check(
      'a real session-tile tab still clears the pending state after the ignored pane-host change',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && h.timers.size === 0
    )
  }

  // ── a non-chat active tab showing the draft placeholder is not a draft tab ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)

    ui.ws.setAttribute('data-active', 'false')
    const routeTab = new FakeNode('div')

    routeTab.setAttribute('data-tree-tab', 'route-tile:r1')
    routeTab.setAttribute('data-active', 'true')
    const routeLabel = new FakeNode('span')

    routeLabel.setAttribute('data-slot', 'pane-tab-label')
    routeLabel.textContent = 'i18n:ghost'
    routeTab.appendChild(routeLabel)
    ui.list.appendChild(routeTab)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'a route-tile active tab labelled with the placeholder text is not treated as an untitled draft tab: ghost and cover still show',
      Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)) && doc.documentElement.hasAttribute(api.WAIT_ATTR)
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── split view: cover, inert, ghost and strip wait follow the clicked column ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const btn = new FakeNode('button')

    btn.className = 'portal-new-session-main'
    bodyEl.appendChild(btn)
    const left = makeColumn(bodyEl, { id: 'grp-left', anchor: 'workspace', pane: 'workspace', unfocused: true })
    const right = makeColumn(bodyEl, { id: 'grp-right', anchor: 'session-tile:s1', pane: 'session-tile:s1' })
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: btn, button: 0 })
    h.fire('click', eventFor(btn))
    check(
      'split view: a sidebar click veils and inerts only the focused column, leaving the other column interactive',
      right.surface.hasAttribute('data-veneer-nc-cover') &&
        right.surface.hasAttribute('inert') &&
        !left.surface.hasAttribute('data-veneer-nc-cover') &&
        !left.surface.hasAttribute('inert') &&
        Boolean(right.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        right.strip.hasAttribute('data-veneer-nc-strip') &&
        left.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !left.strip.hasAttribute('data-veneer-nc-strip')
    )

    // The other column showing another unseen session is not arrival.
    left.surface.setAttribute('data-session-anchor', 'session-tile:intruder')
    list[0]?.cb()
    check(
      'split view: the new pane appearing in the other column is not arrival',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) && btn.hasAttribute(api.PENDING_ATTR)
    )

    right.surface.setAttribute('data-session-anchor', 'session-tile:new-b')
    list[0]?.cb()
    check(
      'split view: arrival in the click\'s own column lifts the cover and clears its inert',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        !right.surface.hasAttribute('inert') &&
        !left.surface.hasAttribute('inert') &&
        !btn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0
    )
  }

  // ── split view: the strip "+" targets the column it sits in, even unfocused ──
  {
    const { doc, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const left = makeColumn(bodyEl, { id: 'grp-left', anchor: 'workspace', pane: 'workspace', unfocused: true })
    const right = makeColumn(bodyEl, { id: 'grp-right', anchor: 'session-tile:s1', pane: 'session-tile:s1' })
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: left.plusBtn, button: 0 })
    h.fire('click', eventFor(left.plusBtn))
    check(
      'split view: the strip "+" veils and inerts its own column and puts the ghost in its own strip only',
      left.surface.hasAttribute('data-veneer-nc-cover') &&
        left.surface.hasAttribute('inert') &&
        Boolean(left.list.querySelector(`[${api.GHOST_ATTR}]`)) &&
        left.strip.hasAttribute('data-veneer-nc-strip') &&
        !right.surface.hasAttribute('data-veneer-nc-cover') &&
        !right.surface.hasAttribute('inert') &&
        right.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !right.strip.hasAttribute('data-veneer-nc-strip')
    )
    h.runTimer(api.LIMIT_MS)
  }

  // ── classic shell: the portal-only module stays inert ──
  {
    const { doc, bodyEl } = makeDoc()

    doc.documentElement.removeAttribute('data-shell')
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', eventFor(ui.btn))
    h.fire('pointerdown', { target: ui.plusBtn, button: 0 })
    h.fire('click', eventFor(ui.plusBtn))
    check(
      'outside the portal shell no New chat entry is matched: no pending mark and no timers',
      !ui.btn.hasAttribute(api.PENDING_ATTR) && !ui.plusBtn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0
    )
  }

  // ── fail-safes: press leash, 8 s cap, missing tablist, React wipe, row remount, dispose ──
  {
    const { doc, head, bodyEl } = makeDoc()
    const win = { location: { hash: '#/sess-1', pathname: '' } }
    const { FakeObserver, list } = makeObserverClass()
    const api = makeModule(doc, FakeObserver, win)
    const ui = makeUi(bodyEl)
    const h = makeCtx()

    api.plugin.register(h.ctx)

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    check('a bare press arms only the leash timer', h.timers.size === 1)
    const leashFired = h.runTimer(api.PRESS_MS)

    check('the press leash drops a spinner for a press that never became a click', leashFired && !ui.btn.hasAttribute(api.PENDING_ATTR))

    h.fire('pointerdown', { target: ui.btn, button: 2 })
    check('a non-primary press does not arm the row', !ui.btn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 0)

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('pointercancel', { target: ui.btn })
    check(
      'a cancelled press keeps the mark only until the press leash drops it',
      ui.btn.hasAttribute(api.PENDING_ATTR) && h.timers.size === 1 && h.runTimer(api.PRESS_MS) && !ui.btn.hasAttribute(api.PENDING_ATTR)
    )

    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn })
    check('cap scenario: the ghost is up', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    h.fire('click', { target: ui.btn })
    check('a second click while pending re-arms nothing', h.timers.size === 1 && [...h.timers.values()].every(t => t.ms === api.LIMIT_MS))

    const capFired = h.runTimer(api.LIMIT_MS)

    check(
      'the 8 s cap clears the ghost, the pending mark and the timers',
      capFired &&
        ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !ui.btn.hasAttribute(api.PENDING_ATTR) &&
        h.timers.size === 0
    )
    check(
      'the 8 s cap also lifts the veil and drops the waiting pill',
      !doc.documentElement.hasAttribute(api.WAIT_ATTR) && bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null
    )

    ui.list.remove()
    h.fire('pointerdown', { target: ui.btn, button: 0 })
    h.fire('click', { target: ui.btn })
    check(
      'no tablist at the click: no ghost anywhere and no crash',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null && doc.querySelectorAll(`[${api.GHOST_ATTR}]`).length === 0
    )
    check(
      'without a tablist the veil and pill still show',
      doc.documentElement.hasAttribute(api.WAIT_ATTR) && Boolean(bodyEl.querySelector(`[${api.PILL_ATTR}]`))
    )

    ui.strip.appendChild(ui.list)
    list[0]?.cb()
    check('the ghost lands on the next mutation once the strip is back', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    ui.list.querySelector(`[${api.GHOST_ATTR}]`)?.remove()
    list[0]?.cb()
    check('a ghost dropped by a React commit is re-inserted by the observer', Boolean(ui.list.querySelector(`[${api.GHOST_ATTR}]`)))

    ui.btn.remove()
    const btn2 = new FakeNode('button')

    btn2.className = 'portal-new-session-main'
    bodyEl.appendChild(btn2)
    list[0]?.cb()
    check('a remounted row button regains the pending mark', btn2.hasAttribute(api.PENDING_ATTR))

    for (const dispose of h.disposers) {
      dispose()
    }

    check(
      'dispose removes the ghost, the pending mark, the veil, the pill, the stylesheet and the observer',
      ui.list.querySelector(`[${api.GHOST_ATTR}]`) === null &&
        !btn2.hasAttribute(api.PENDING_ATTR) &&
        !doc.documentElement.hasAttribute(api.WAIT_ATTR) &&
        bodyEl.querySelector(`[${api.PILL_ATTR}]`) === null &&
        !head.children.some(el => el.id === api.STYLE_ID) &&
        list[0]?.disconnected === true
    )
  }
}

// ── 2g. plugin-importer · profile picker (shipped source) ────────────────────
async function pluginImporterChecks() {
  console.log('\n[logic] plugin-importer · profile picker (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'plugin-importer', 'desktop', 'plugin.js'), 'utf8')
  const rowsBlock = extract(source, ['function halfState', 'function readDecisions'])

  check('halfState + pythonRows extracted from the shipped source', Boolean(rowsBlock))
  if (!rowsBlock) {
    return
  }

  const t = key => key
  const jsx = (type, props, key) => ({ type, props, key })
  const { pythonRows, importSummary } = new Function(
    't', 'jsx', 'ERROR_STYLE', `${rowsBlock}\nreturn { pythonRows, importSummary }`
  )(t, jsx, {})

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
  const partial = { profiles: [
    { name: 'a', target: '/a/x', error: 'denied', copied: false },
    { name: 'b', target: '/b/x', copied: false }
  ] }
  const partialRows = pythonRows(t, partial)
  check('failed profile copies are distinguished from unchanged targets',
    partialRows[0].props.children.includes('result.copyFailed') &&
      partialRows[1].props.children.includes('result.current'))
  const summary = importSummary({
    items: [
      { name: 'x', desktopError: 'copy failed', python: partial },
      { name: 'y', python: { profiles: [partial.profiles[0]] } },
      { name: 'z', desktop: { copied: true } }
    ],
    errors: [{ dir: 'invalid' }],
    enable: { failed: [{ name: 'x', profile: 'b', error: 'refused' }] }
  })
  check('partial copies warn alongside activation and manifest errors without counting fully failed imports',
    summary.count === 2 && summary.failures === 5, JSON.stringify(summary))

  const toggleBlock = extract(source, ['const toggleProfile = name =>', 'const selected = new Set(picked)'])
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

  const resultBlock = extract(source, ['function halfState', 'async function notifyImport'])
  check('ResultView extracted from the shipped source', Boolean(resultBlock))
  if (resultBlock) {
    const { ResultView: renderResult } = new Function(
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
    const ResultView = ({ result }) => renderResult({ result, summary: importSummary(result) })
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
    const failedText = treeText(ResultView({
      result: {
        directory: '/in',
        items: [{ name: 'x', python: partial }],
        enable: { failed: [{ profile: 'b', name: 'x', error: 'refused' }] }
      }
    }))
    check('partial failures are visible in the summary and identify the affected profile',
      failedText.includes('status.doneWithErrors') && failedText.includes('b · x (refused)'), failedText)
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
    // reload_needed separates "config written" from "the gateway must re-read the package":
    // copied python files with unchanged config still need the restart notice; a result that
    // explicitly says nothing needs reloading stays quiet; an old backend without the field
    // keeps the previous behaviour.
    const notice = (extra) => treeText(ResultView({
      result: {
        directory: '/in',
        items: [],
        enable: Object.assign({ enabled: ['alpha'], failed: [], gateway_reloaded: false, pendingReload: [] }, extra)
      }
    }))
    check('copied files with an unchanged config still show the restart notice (reload_needed)',
      notice({ changed: false, reload_needed: true, pendingReload: ['ops'] })
        .includes('result.gatewayNotReloaded (ops)'))
    check('a result that says reload_needed:false renders no restart notice',
      !notice({ changed: true, reload_needed: false }).includes('result.gatewayNotReloaded'))
    check('an old backend without reload_needed keeps the restart notice',
      notice({ changed: true }).includes('result.gatewayNotReloaded'))
    check('a copied package can need a reload even when activation failed for every key',
      notice({ enabled: [], reload_needed: true, pendingReload: ['ops'] }).includes('result.gatewayNotReloaded (ops)'))
    check('an old backend with no enabled keys stays quiet',
      !notice({ enabled: [] }).includes('result.gatewayNotReloaded'))
  }

  // Render the shipped settings page, holding each REST call until the test
  // releases it. Reuse hook slots across renders, including event-handler refs.
  const hooks = []
  const calls = []
  let cursor, nodes
  const useRef = initial => (hooks[cursor++] ??= { current: initial })
  function useState(initial) {
    const slot = useRef(typeof initial === 'function' ? initial() : initial)
    return [slot.current, value => { slot.current = typeof value === 'function' ? value(slot.current) : value }]
  }
  function useEffect(run, deps) {
    const slot = useRef()
    if (!slot.current || deps.some((value, i) => value !== slot.current[i])) {
      slot.cleanup?.()
      slot.current = deps
      slot.cleanup = run()
    }
  }
  function useMemo(build, deps) {
    const slot = useRef()
    if (!slot.current || deps.some((value, i) => value !== slot.current[i])) {
      slot.current = deps
      slot.value = build()
    }
    return slot.value
  }
  const mock = {
    useState, useRef, useEffect, useMemo, usePluginI18n: () => t, jsx, jsxs: jsx, ID: 'plugin-importer',
    MONO: {}, MUTED: {}, ERROR_STYLE: {}, Button: 'Button', Checkbox: 'Checkbox', Input: 'Input',
    lastDirectory: () => '/plugins', rememberDirectory() {}, importSummary, ResultView: 'ResultView',
    host: { notify: async () => { throw Error('notification unavailable') } },
    restDoor: (route, options) => new Promise(resolve => calls.push({ route, ...options, resolve })),
    osDoor: { pickOpenPath: () => new Promise(resolve => calls.push({ route: 'pick', resolve })) }
  }
  const settings = extract(source, ['const SETTINGS_CSS', 'const MESSAGES']) +
    extract(source, ['async function notifyImport', 'export default'])
  const SettingsPage = new Function(...Object.keys(mock), settings + '\nreturn SettingsPage')(...Object.values(mock))
  function render() {
    cursor = 0
    nodes = []
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit)
      if (!node?.props) return
      nodes.push(node)
      visit(node.props.children)
    }
    visit(SettingsPage())
  }
  const button = id => nodes.find(node => node.props.children === 'button.' + id)?.props
  const checks = () => nodes.filter(node => node.type === 'Checkbox')
  render()
  check('initial profile request blocks import', calls[0].route === '/profiles' && calls[0].method === 'GET' && button('import').disabled)
  calls.shift().resolve({ ok: false, error: 'offline' })
  await Promise.resolve()
  render()
  const legacyRun = button('import').onClick()
  check('profile lookup failure allows legacy import', calls[0].route === '/import' &&
    calls[0].body.directory === '/plugins' && !('profiles' in calls[0].body))
  calls.shift().resolve({ ok: true, data: { items: [] } })
  await legacyRun
  render()
  check('notification failure leaves a completed import successful', nodes.some(node => node.type === 'ResultView') &&
    !nodes.some(node => node.props.role === 'alert'))
  button('retry').onClick()
  render()
  check('retry waits for profiles before allowing more writes', calls[0].route === '/profiles' && button('import').disabled)
  calls.shift().resolve({ ok: true, data: { profiles: [null, { name: 'ops', active: true }, { name: 'other' }] } })
  await Promise.resolve()
  render()
  check('a successful retry selects all available profiles', checks().length === 2 && checks().every(node => node.props.checked))
  const previousReport = nodes.find(node => node.type === 'ResultView')
  const previousOption = checks()[0]
  nodes.find(node => node.type === 'Input').props.onChange({ target: { value: '/edited' } })
  render()
  check('directory edits reuse the previous report and profile options',
    nodes.includes(previousReport) && checks()[0] === previousOption &&
    nodes.find(node => node.type === 'Input').props.value === '/edited')
  checks().forEach(node => node.props.onCheckedChange(false))
  render()
  await button('import').onClick()
  render()
  check('an empty selection blocks import and explains why', button('import').disabled &&
    calls.length === 0 && nodes.some(node => node.props.children === 'error.noProfile'))
  button('current').onClick()
  render()
  check('choosing the current profile clears the selection error', !button('import').disabled &&
    !nodes.some(node => node.props.role === 'alert'))
  const pick = button('browse').onClick()
  button('import').onClick()
  check('import cannot race an open picker', calls.length === 1 && calls[0].route === 'pick')
  calls.shift().resolve('/new')
  await pick
  render()
  let finishNotification
  mock.host.notify = () => new Promise(resolve => { finishNotification = resolve })
  const importing = button('import').onClick()
  button('import').onClick()
  check('a double click posts only the checked profiles once', calls.length === 1 && calls[0].method === 'POST' &&
    calls[0].body.directory === '/new' && JSON.stringify(calls[0].body.profiles) === '["ops"]')
  render()
  check('a pending import exposes its busy state and locks the choices',
    checks().every(node => node.props.disabled) && nodes.some(node => node.props['aria-busy'] === true))
  calls.shift().resolve({ ok: true, data: { items: [{ name: 'x', desktop: {} }] } })
  await Promise.resolve()
  render()
  const report = nodes.find(node => node.type === 'ResultView')
  check('a slow notification does not block new actions or the new report',
    Boolean(finishNotification) && button('import')?.disabled === false && report !== previousReport &&
    report?.props.summary.count === 1 && checks().every(node => !node.props.disabled))
  finishNotification?.()
  await importing
  for (const slot of hooks) slot.cleanup?.()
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

// ── 2z. git-ops · audit fix regressions (shipped source) ─────────────────────
/** Static/behavioural pins for the audit fixes whose shape is the contract. */
async function gitopsFixRegressionChecks() {
  console.log('\n[logic] git-ops · audit fix regressions (shipped source)')

  const source = fs.readFileSync(path.join(REPO, 'git-ops', 'desktop', 'plugin.js'), 'utf8')

  // D2：max-h-28 应用 CSS 里没有（inert）；max-h-32 是已生成的工具类。
  check('the repo list uses an emitted max-height utility', !/max-h-28/.test(source) &&
    source.includes("className: 'max-h-32 shrink-0 overflow-auto rounded border'"))

  // D3：commit/push 的 submodules 是数组，pull 才是判定对象。
  check('the operation-log note reads only the pull verdict object',
    source.includes('!Array.isArray(data.submodules) ? data.submodules : null'))

  // D5：关 diff 弹窗要作废在途请求。
  check('closing the diff dialog invalidates the in-flight diff answer',
    source.includes('if (!open) { diffSeq.current += 1; setDiff(null) }'))

  // D6：filterActive 用 trim 后的过滤值。
  check('filterActive is derived from the trimmed filter values',
    source.includes('const filterActive = Boolean(term || suffix)') &&
      source.includes('const term = debTerm.trim()') && source.includes('const suffix = debSuffix.trim()') &&
      source.includes('onOpen: openInEditor,\n              onOpenWith: openWithDefault\n            }, repo)'))

  // C3：ShipSplit 菜单项与 onSelect 都看外层 disabled；run() 自己复核门闩。
  check('ship-split menu items honour the outer disabled and re-check it on select',
    source.includes('disabled: disabled || (id !== \'push\' && commitDisabled),') &&
      source.includes('if (disabled) return; onValueChange(id); onTrigger(id)'))
  check('run() re-reads the gate before mutating and releases its latch in finally',
    source.includes('if (blockedRef.current) return null') &&
      source.includes("if (pendingRef.current && kind !== 'operation') return null") &&
      source.includes('pendingRef.current = Boolean(pending)') &&
      !source.includes('blockedRef.current = Boolean(busy)') &&
      source.includes(`      blockedRef.current = false
      setBusy('')
    }
  }, [repo, t, toast, recordLog, refresh])`))

  check('events invalidate before publishing the change, not after search starts its read',
    source.includes('invalidateFiles(payload.repo)\n        const prev = $gitChange.get()') &&
    source.includes('if (change.seq === seenChange.current) return') &&
    source.includes('if (!repo || !paneVisible) return'))
  // The agent commits from its shell (terminal / execute_code), which emits no
  // plugin.<id>.* frame: a finished repo-touching tool pokes the change edge instead, so
  // the pane stops waiting out the poll's 12x backoff cap.
  check('a repo-touching agent tool pokes the change edge, throttled',
    source.includes("on('tool.complete', (event) => {") &&
      source.includes("if (typeof payload.name === 'string' && REPO_TOOLS.has(payload.name)) pokeRepoChange()") &&
      source.includes("const REPO_TOOLS = new Set(['terminal', 'execute_code', 'write_file', 'patch', 'tool_call', 'delegate_task'])") &&
      source.includes('if (toolPokeTimer) return'))
  {
    const start = source.indexOf('const TOOL_POKE_MS')
    const end = start < 0 ? -1 : source.indexOf('\n}\n', source.indexOf('function pokeRepoChange()', start))
    const block = start < 0 || end < 0 ? '' : source.slice(start, end + 3)
    if (!block) {
      fail('could not extract the tool-poke throttle from the plugin source')
    } else {
      try {
        const clock = { now: 100000 }
        const timers = []
        const $gitChange = { state: { seq: 0, kind: '', repo: '' },
          get() { return this.state }, set(v) { this.state = v } }
        const scopedTimeout = (fn, ms) => { timers.push({ fn, ms }); return () => {} }
        const poke = new Function('$gitChange', 'scopedTimeout', 'Date',
          `${block}\n; return pokeRepoChange`)($gitChange, scopedTimeout, { now: () => clock.now })
        poke()
        check('a tool completion pokes at once when the window is clear',
          $gitChange.state.seq === 1 && $gitChange.state.kind === 'tool' && $gitChange.state.repo === ''
            && timers.length === 0, `seq=${$gitChange.state.seq} timers=${timers.length}`)
        clock.now += 500
        poke()
        poke()
        check('completions inside the window coalesce into ONE trailing poke',
          $gitChange.state.seq === 1 && timers.length === 1 && timers[0].ms === 1500,
          `seq=${$gitChange.state.seq} timers=${JSON.stringify(timers.map((t) => t.ms))}`)
        clock.now += 1500
        timers[0].fn()
        check('the trailing poke lands once the window elapses',
          $gitChange.state.seq === 2, `seq=${$gitChange.state.seq}`)
        clock.now += 100
        poke()
        check('the trailing poke re-arms the window for the next call',
          $gitChange.state.seq === 2 && timers.length === 2 && timers[1].ms === 1900,
          `seq=${$gitChange.state.seq} ms=${timers[1] && timers[1].ms}`)
        clock.now += 1900
        poke()
        check('a call after the window pokes at once, not on a timer',
          $gitChange.state.seq === 3 && timers.length === 2,
          `seq=${$gitChange.state.seq} timers=${timers.length}`)
      } catch (error) {
        fail(`the tool-poke harness did not evaluate: ${error.message}`)
      }
    }
  }
  check('loadFiles drops superseded answers and shares an in-flight listing per key',
    source.includes('if (mine !== filesSeq.current) return') &&
      source.includes('const pending = filePending.get(key)') &&
      source.includes('if (mine === filesSeq.current) setFileBusy(false)'))

  // R2：切仓库清列表；搜索面板按 repo 重挂载。
  check('a repo switch clears the file list and bumps the listing token',
    source.includes('useEffect(() => {\n    filesSeq.current += 1\n    setFileBusy(false)\n    setFileList([])\n  }, [repo])'))

  check('the selected repo, scan and status request must all still own the read',
    source.includes('normPath(target) === normPath(repoRef.current)') &&
    source.includes('(token === null || token === scanSeq.current)') &&
    source.includes('mine === refreshSeq.current && current()'))
  check('the poll tick skips backoff for a superseded answer',
    source.includes('if (st === undefined) {\n        if (!cancelled) schedule(tick, delay)\n        return\n      }'))
  check('a superseded listing cannot write either the cache or the pane',
    source.includes('if (filePending.get(key) !== request) return null') &&
    source.includes('if (mine === filesSeq.current && paths) setFileList(paths)'))
  check('a repo switch clears fileBusy and a cache hit settles it',
    source.includes('filesSeq.current += 1\n    setFileBusy(false)\n    setFileList([])') &&
      source.includes('{ setFileList(cached.files); setFileBusy(false); return }'))
  check('repo and workspace switches share the dialog teardown',
    source.includes("selectRepo('')") && source.includes('selectRepo(r.path)') &&
    source.includes('diffSeq.current += 1\n    setDiff(null)\n    setDiscardRequest(null)'))

  // L10：scan 无仓库可显示或整体失败时清掉旧状态并带出错误。
  check('scan clears the previous status and reports the failure',
    source.includes('setStatusError(fallbackError)') &&
      source.includes('setStatusError((err && err.message) || String(err))') &&
      source.includes("!repoReady ? statusError || t('git.noGit')"))

  // run() 的锁闩必须在它自己的 finally 里释放：commitAndPush 在 await 的微任务里连续调
  // 第二次 run（子模块 push / 父仓库 push），React 18/19 还没从 setBusy('') 重渲染，靠渲染
  // 清闩会让第二次 run 直接返回 null，父仓库不 push 还弹假警告。同时 pending 时闩必须保持。
  {
    const start = '  const run = useCallback(async (kind, path, body, describe, notify = false, poke = true) => {'
    const endMark = '\n  }, [repo, t, toast, recordLog, refresh])\n'
    const at = source.indexOf(start)
    const end = at < 0 ? -1 : source.indexOf(endMark, at)
    const runDecl = at < 0 || end < 0 ? null : source.slice(at, end + endMark.length)
    if (!runDecl) {
      fail('could not extract run() from the plugin source')
    } else {
      try {
        const mkRun = new Function(
          'repo', 'blockedRef', 'pendingRef', 'setBusy', 'refreshedAt', 'api', 'recordLog',
          'GIT_EVENTS', 'invalidateFiles', '$gitChange', 'pokeCodingBar', 'toast', 't', 'console',
          'useCallback', 'repoRef', 'refresh',
          `${runDecl}\n; return run`
        )
        const make = () => {
          const st = { calls: [], busy: [], hook: null }
          const blockedRef = { current: false }
          const pendingRef = { current: false }
          const run = mkRun(
            'C:/w/repo', blockedRef, pendingRef, (v) => st.busy.push(v), { current: 0 },
            async (path) => { st.calls.push(path); if (st.hook) st.hook(); return { ok: true } },
            () => {}, ['commit', 'push'], () => {},
            { get: () => ({ seq: 0 }), set() {} }, () => {}, () => {}, (key) => key,
            { warn() {} }, (fn) => fn, { current: 'C:/w/repo' }, () => {}
          )
          return { st, blockedRef, pendingRef, run }
        }

        const a = make()
        const r1 = await a.run('commit', '/commit', { repo: 'C:/w/repo' }, () => 'ok')
        const r2 = await a.run('push', '/push', { repo: 'C:/w/repo' }, () => 'ok')
        check('run() releases its latch in finally so an awaited follow-up mutation runs',
          Boolean(r1) && Boolean(r2) && a.st.calls.length === 2 && a.blockedRef.current === false
            && a.st.busy.join(',') === 'commit,,push,',
          `r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)} calls=${a.st.calls.length} blocked=${a.blockedRef.current} busy=${a.st.busy.join(',')}`)

        // An unfinished rebase/merge (pending) refuses commit/push/pull but MUST still let
        // run('operation') through — continue/abort is the only way out of that state, and
        // the banner buttons only disable on busy. The run latch itself is released in
        // finally even while pending stays true.
        const b = make()
        b.st.hook = () => { b.pendingRef.current = true }
        await b.run('pull', '/pull', { repo: 'C:/w/repo' }, () => 'ok')
        const r3 = await b.run('push', '/push', { repo: 'C:/w/repo' }, () => 'ok')
        const rOp = await b.run('operation', '/operation', { repo: 'C:/w/repo', action: 'abort' }, () => 'ok')
        check('an unfinished operation refuses commit/push but still allows finishing itself',
          b.blockedRef.current === false && r3 === null && Boolean(rOp) && b.st.calls.length === 2
            && b.st.calls[0] === '/pull' && b.st.calls[1] === '/operation',
          `r3=${JSON.stringify(r3)} op=${JSON.stringify(rOp)} calls=${JSON.stringify(b.st.calls)} blocked=${b.blockedRef.current}`)
        const rPendingAgain = await b.run('commit', '/commit', { repo: 'C:/w/repo' }, () => 'ok')
        check('a finished operation still refuses the next commit while pending remains',
          rPendingAgain === null && b.st.calls.length === 2,
          `r=${JSON.stringify(rPendingAgain)} calls=${b.st.calls.length}`)

        const c = make()
        c.blockedRef.current = true
        const r4 = await c.run('commit', '/commit', { repo: 'C:/w/repo' }, () => 'ok')
        check('a stale click while the latch is set sends no request', r4 === null && c.st.calls.length === 0)
      } catch (error) {
        fail(`run() harness did not evaluate: ${error.message}`)
      }
    }
  }

  // D8：clampInt 把空串/null 当「未填写」回退默认值，而不是夹到最小值。
  {
    const m = /const clampInt = \(value, min, max, fallback\) => \{[\s\S]*?\n\}\n/.exec(source)
    if (!m) {
      fail('could not extract clampInt from the plugin source')
    } else {
      try {
        const clampInt = new Function(`${m[0]}; return clampInt`)()
        check("clampInt('' / null / ' ' / non-numeric) falls back to the default",
          clampInt('', 2, 120, 5) === 5 && clampInt(null, 2, 120, 5) === 5 &&
            clampInt('  ', 2, 120, 5) === 5 && clampInt('abc', 2, 120, 5) === 5 &&
            clampInt(false, 2, 120, 5) === 5)
        check('clampInt still clamps real numbers',
          clampInt(1, 2, 120, 5) === 2 && clampInt(500, 2, 120, 5) === 120 &&
            clampInt('7', 2, 120, 5) === 7 && clampInt(0, 1, 8, 6) === 1)
      } catch (error) {
        fail(`the clampInt slice did not evaluate: ${error.message}`)
      }
    }
  }

  // 响应速度：扫描先出列表再逐行补状态；未跟踪行不探 /tgit；输入/悬停/滚动不再重渲染列表。
  check('scan asks for probe=0 and fills pending rows in after the list paints',
    source.includes("${fresh ? '&fresh=1' : ''}&probe=0") &&
      source.includes('const rest = found.filter((r) => r.pending && normPath(r.path) !== normPath(pick.path))') &&
      source.includes('if (rest.length) probeRows(rest)') &&
      source.includes('probeRows = useCallback((rows) => {') &&
      source.includes('Math.min(4, queue.length)') &&
      source.includes('if (seq !== scanSeq.current) return') &&
      source.includes('await refreshRow(row.path, seq)'))
  check('a pending row says it is loading and a failed one reports the reason',
    source.includes("children: r.pending ? '…' : r.error ? t('git.unreadable')") &&
      source.includes('? { ...r, pending: false, error: err.message }'))
  // 点击变更行：首选方式由设置决定，其余按 TortoiseGit → 编辑器 → 面板内 diff 回退。
  {
    const start = source.indexOf('  const openItem = useCallback(async (path, code) => {')
    const endMark = '\n  }, [repo, base, browserSuffixes, prefs.editor, prefs.changeClick, openDiff])\n'
    const end = start < 0 ? -1 : source.indexOf(endMark, start)
    const decl = start < 0 || end < 0 ? null : source.slice(start, end + endMark.length)
    if (!decl) {
      fail('could not extract openItem from the plugin source')
    } else {
      try {
        const mkOpen = new Function(
          'repo', 'base', 'browserSuffixes', 'prefs', 'isDeletedCode', 'isBrowserFile',
          'openWithSystem', 'openDiff', 'api', 'console', 'useCallback', 'repoRef', 'diffSeq',
          `${decl}\n; return openItem`
        )
        const make = (prefs, failRoutes = [], reason = '404 not found') => {
          const st = { routes: [], diffs: [] }
          const open = mkOpen(
            'C:/w/repo', 'C:/w/repo', [], prefs,
            (codePart) => String(codePart || '').includes('D'),
            () => false,
            async () => false,
            async (path, untracked) => { st.diffs.push([path, untracked]) },
            async (route) => {
              st.routes.push(route)
              if (failRoutes.includes(route)) throw new Error(reason)
              return { ok: true }
            },
            { warn() {} },
            (fn) => fn, { current: 'C:/w/repo' }, { current: 0 }
          )
          return { st, open }
        }

        const a = make({ changeClick: 'tgit', editor: 'auto' })
        await a.open('a.txt', '.M')
        check('the default row click still tries TortoiseGit first',
          a.st.routes.join(',') === '/tgit' && a.st.diffs.length === 0,
          `routes=${a.st.routes} diffs=${JSON.stringify(a.st.diffs)}`)

        const b = make({ changeClick: 'diff', editor: 'auto' })
        await b.open('a.txt', '.M')
        check('choosing the in-pane diff skips TortoiseGit and the editor entirely',
          b.st.routes.length === 0 && b.st.diffs.length === 1 && b.st.diffs[0][1] === false,
          `routes=${b.st.routes} diffs=${JSON.stringify(b.st.diffs)}`)

        const c = make({ changeClick: 'editor', editor: 'auto' })
        await c.open('a.txt', '.M')
        check('choosing the editor opens /open first',
          c.st.routes.join(',') === '/open' && c.st.diffs.length === 0, `routes=${c.st.routes}`)

        const d = make({ changeClick: 'editor', editor: 'auto' }, ['/open', '/vscode', '/tgit'])
        await d.open('a.txt', '.M')
        check('an editor that refuses falls back to TortoiseGit, then the in-pane diff',
          d.st.routes.join(',') === '/open,/vscode,/tgit' && d.st.diffs.length === 1,
          `routes=${d.st.routes} diffs=${JSON.stringify(d.st.diffs)}`)

        const e = make({ changeClick: 'diff', editor: 'auto' })
        await e.open('b.txt', '??')
        check('an untracked row opens its diff directly when diff is first',
          e.st.diffs.length === 1 && e.st.diffs[0][1] === true, JSON.stringify(e.st.diffs))

        const f = make({ changeClick: 'editor', editor: 'auto' }, ['/open', '/vscode', '/tgit'])
        await f.open('b.txt', '??')
        check('a failing untracked click never probes TortoiseGit',
          f.st.routes.join(',') === '/open,/vscode' && f.st.diffs.length === 1 && f.st.diffs[0][1] === true,
          `routes=${f.st.routes} diffs=${JSON.stringify(f.st.diffs)}`)

        const g = make({ changeClick: 'tgit', editor: 'auto' }, ['/tgit', '/open', '/vscode'])
        await g.open('a.txt', '.M')
        check('every door refusing ends in the in-pane diff',
          g.st.routes.join(',') === '/tgit,/open,/vscode' && g.st.diffs.length === 1,
          `routes=${g.st.routes} diffs=${JSON.stringify(g.st.diffs)}`)

        const h = make({ changeClick: 'editor' }, ['/open', '/tgit'], 'cannot start editor')
        await h.open('missing.txt', '.D')
        check('a deleted file skips the editor and falls back from TortoiseGit to diff',
          h.st.routes.join(',') === '/tgit' && h.st.diffs[0]?.[0] === 'missing.txt')
        await h.open('new.txt', '??')
        check('a launch failure never retries the same editor via the legacy alias',
          h.st.routes.join(',') === '/tgit,/open' && h.st.diffs[1]?.[0] === 'new.txt')

        const race = make({ changeClick: 'tgit' }, ['/tgit', '/open'], 'unavailable')
        await Promise.all([race.open('old', '.M'), race.open('new', '.M')])
        check('a late failure only opens a fallback for the latest click',
          race.st.routes.join(',') === '/tgit,/tgit,/open' && race.st.diffs.length === 1 && race.st.diffs[0][0] === 'new')
      } catch (error) {
        fail(`openItem harness did not evaluate: ${error.message}`)
      }
    }
  }
  check('the settings page edits the row-click choice',
    source.includes('draft.changeClick') && source.includes('ROW_CLICK_CHOICES.map('))
  {
    const enAt = source.indexOf('\n  en: {')
    const zh = enAt < 0 ? '' : source.slice(source.indexOf('  zh: {'), enAt)
    const en = enAt < 0 ? '' : source.slice(enAt)
    for (const [label, bundle] of [['zh', zh], ['en', en]]) {
      check(`the ${label} bundle carries every row-click label`,
        ['rowClickLabel', 'rowClickHint', 'rowClickTgit', 'rowClickDiff', 'rowClickEditor']
          .every((key) => new RegExp(`\\b${key}:`).test(bundle)))
    }
  }
  check('both lists are memoised against parent re-renders',
    source.includes('const FileList = memo(function FileList(') &&
      source.includes('const SearchList = memo(function SearchList(') &&
      source.includes('const files = (status && status.files) || NO_FILES'))
  check('scroll coalesces to one frame and skips same-window updates',
    source.includes('function useWindowScroll(total, virtual,') &&
      source.includes('return start === oldStart && end === oldEnd ? v : { ...v, top }') &&
      source.includes('raf.current = requestAnimationFrame(() => {'))
  check('the visible-file filter reuses a pre-lowered listing',
    source.includes('filterActive ? onDisk.map((p) => p.toLowerCase()) : null') &&
      source.includes('if (term && !lowerFiles[i].includes(term)) return false'))
  check('the sorted children cache belongs to the expanded directory',
    source.includes('if (dir.children) return dir.children') && source.includes('dir.children = rows.sort('))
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
  bubbleLayoutChecks()
  sidebarToolkitChecks()
  chatSwitchFadeChecks()
  veneerChecks()
  await quickCommandsChecks()
  tabsChecks()
  newchatChecks()
  await import('./test-veneer-runtime.mjs')
}

if (targets.includes('plugin-importer')) {
  await pluginImporterChecks()
}

if (targets.includes('git-ops')) {
  await gitopsChipChecks()
  gitopsReviewRedirectChecks()
  await gitopsBranchMenuChecks()
  await gitopsRemoteBranchMenuChecks()
  await gitopsRemoteMenuChecks()
  gitopsCopyChecks()
  gitopsOpenPathChecks()
  gitopsOpenWithChecks()
  gitopsSearchExpandChecks()
  await gitopsBrowserChecks()
  await gitopsOpenFolderChecks()
  await gitopsPaneLoopChecks()
  await gitopsScanOwnershipChecks()
  await gitopsFixRegressionChecks()
  await import('./test-git-pane.mjs')
}

function runSuite(command, args, suite) {
  console.log(`\n[test] ${suite}`)
  try {
    execFileSync(command, args, { cwd: REPO, stdio: 'inherit', windowsHide: true })
  } catch (error) {
    fail(`${suite} — ${error.message}`)
  }
}

if (!only.length) {
  runSuite(process.execPath, ['tools/test-sync-desktop.mjs'], 'desktop sync in temporary homes')
}

if (process.argv.includes('--python')) {
  const suites = {
    'git-ops': ['test_gitops.py', 'test_api.py'],
    'plugin-importer': ['test_importer.py']
  }
  for (const [id, files] of Object.entries(suites)) {
    if (!targets.includes(id)) continue
    for (const file of files) {
      const script = path.join(id, 'tests', file)
      runSuite(process.env.PYTHON || 'python', ['-X', 'utf8', script], script)
    }
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}`)
process.exit(failures === 0 ? 0 : 1)
