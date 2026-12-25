/**
 * newchat — instant feedback for the sidebar's New chat click.
 *
 * Advanced mode with a chat on screen: the sidebar New chat row stacks a new
 * tab, and core only opens it AFTER the gateway answers `session.create`
 * (app/chat/new-session-tab.ts: "a draft tab only exists once the create
 * answers"). The row itself shows nothing while it waits, so the click reads
 * as dead for as long as that round trip takes.
 *
 * Presentation only, no core edit:
 *  - pointerdown on a New-chat entry (sidebar row, a project row's "+", an
 *    empty project's New chat row, the tab-strip "+") shows a spinner on it
 *    (data-veneer-nc-pending);
 *  - 80 ms after the click, when no new session-tile tab has appeared yet, a
 *    ghost tab (spinner + the draft placeholder name) is placed at the end of
 *    the chat strip's tablist — the strip the real tab lands in — the current
 *    chat is covered by an opaque surface-coloured veil (the old transcript is
 *    NOT shown), and a small "Opening new chat…" pill appears at the top
 *    centre of the window;
 *  - the ghost is pulled in the mutation-observer microtask that sees the real
 *    tab (`session-tile:<id>`), a chat column's active pane switching (portal
 *    `data-zone-pane`) or any location change (draft route, another chat, a
 *    page), i.e. before the frame paints, so the swap never flashes;
 *  - a repeat click on the SAME entry while its create is pending is swallowed
 *    in the capture phase, before core's onClick runs: project "+" and the
 *    tab-strip "+" are not single-flighted in core, so a double click there
 *    would otherwise open two "Untitled chat" tabs;
 *  - a failed create answers with core's error toast (role=alert); an alert
 *    node that was not up at the click clears the pending state at once, so the
 *    next click retries instead of being swallowed;
 *  - the strip "+" on an ACTIVE untitled draft tab is core's
 *    frontUntouchedDraftTab (no create, no new tab): no ghost/veil is painted
 *    and the press drops at the grace. A Browser (preview-tile:*) tab's "+"
 *    mints another Browser tab, not a chat, and is never a New-chat entry;
 *  - fail-safes: an 8 s cap after the click, a 1.5 s leash for a press that
 *    never became a click (dragged off the row), and dispose removes style,
 *    listeners, observer, veil state and any ghost.
 *
 * The DOM anchors are core's shipped shapes: the sidebar row
 * `button.portal-new-session-main` in `[data-slot="new-session-split"]`
 * (sidebar/simplified-new-session.tsx), a project row's New chat `+`
 * (`button.portal-project-new`) and an empty project's New chat row
 * (`button.portal-project-empty-new`) (sidebar/portal/portal-agent-projects.tsx),
 * the tab-strip "+" (a `<button>` in a `<span>` directly under the strip's
 * `[role="tablist"]`, ui/pane-tab.tsx PaneStripGlyph / tree-group.tsx), and
 * `[data-zone-tabstrip]` → `[role="tablist"]` → `[data-tree-tab]`
 * (ui/pane-tab.tsx PaneTabStrip; tile tabs are `session-tile:<storedId>`).
 * Portal shell only (all of these are portal chrome).
 *
 * No core edit. Disable the module's switch to restore the stock click.
 */

const ID = 'newchat'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const I18N_NS = 'newchat'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'veneer-newchat-css'

const BTN_SEL = 'button.portal-new-session-main'
const BTN_SELS = [BTN_SEL, 'button.portal-project-new', 'button.portal-project-empty-new']
const PENDING_ATTR = 'data-veneer-nc-pending'
const GHOST_ATTR = 'data-veneer-nc-ghost'
const SPIN_ATTR = 'data-veneer-nc-spin'
const LABEL_ATTR = 'data-veneer-nc-label'
/** Set on the document root while waiting: veils every chat surface. */
const WAIT_ATTR = 'data-veneer-nc-waiting'
/** The floating "Opening new chat…" pill, appended to <body>. */
const PILL_ATTR = 'data-veneer-nc-pill'
const STRIP_SEL = '[data-zone-tabstrip]'
const TABLIST_SEL = '[role="tablist"]'
const TAB_SEL = '[data-tree-tab]'
const ZONE_SEL = '[data-tree-group]'
const SURFACE_SEL = '[data-chat-surface]'
const LABEL_SEL = '[data-slot="pane-tab-label"]'
const WORKSPACE_TAB_SEL = '[data-tree-tab="workspace"]'
const SESSION_PREFIX = 'session-tile:'
const PREVIEW_PREFIX = 'preview-tile:'

/** Long enough that a switch that settles in a few frames never shows a ghost. */
const GRACE_MS = 80
/** Cap on the whole pending presentation (a failed create answers with a toast). */
const LIMIT_MS = 8000
/** A pointerdown that produces no click (drag off the row) drops its spinner here. */
const PRESS_MS = 1500

// Shaped from the strip's own PaneTab (h-full flex item, active-tab surface and
// underline) and from `.portal-chrome-button` sizing for the row spinner, so the
// ghost blends into the strip until the real tab replaces it.
const CSS = [
  '@keyframes veneer-nc-spin { to { transform: rotate(360deg); } }',
  `:root[data-shell='portal'] [${PENDING_ATTR}]::after {`,
  '  content: "";',
  '  display: block;',
  '  flex: none;',
  '  margin-left: auto;',
  '  width: 0.75rem;',
  '  height: 0.75rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.6;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] {`,
  '  position: relative;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  gap: 0.375rem;',
  '  flex: none;',
  '  height: 100%;',
  '  min-width: 0;',
  '  max-width: 12rem;',
  '  padding: 0 0.5rem;',
  '  overflow: hidden;',
  '  white-space: nowrap;',
  '  font-size: 0.6875rem;',
  '  font-weight: 500;',
  '  line-height: 1;',
  '  color: var(--ui-text-primary);',
  '  border-left: 1px solid var(--ui-stroke-quaternary);',
  '  background-color: var(--pane-tab-active-bg, var(--ui-editor-surface-background));',
  '  box-shadow: inset 0 -2px 0 var(--pane-tab-active-accent, var(--theme-primary));',
  '  pointer-events: none;',
  '  user-select: none;',
  '  -webkit-app-region: no-drag;',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}] {`,
  '  flex: none;',
  '  width: 0.625rem;',
  '  height: 0.625rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.55;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] > [${LABEL_ATTR}] {`,
  '  min-width: 0;',
  '  overflow: hidden;',
  '  text-overflow: ellipsis;',
  '}',
  '@keyframes veneer-nc-veil { from { opacity: 0; } }',
  /* The cover over the chat being left: a pseudo-element on ChatView's root
     (already `relative isolate`). Opaque surface colour, so the old transcript
     is not shown while the new chat waits on session.create; pointer-events auto
     blocks clicks, and ensureWaiting sets `inert` on each covered surface so
     keyboard focus / typing cannot reach the hidden composer either. */
  `:root[data-shell='portal'][${WAIT_ATTR}] ${SURFACE_SEL}::before {`,
  '  content: "";',
  '  position: absolute;',
  '  inset: 0;',
  '  z-index: 40;',
  '  pointer-events: auto;',
  '  background-color: var(--portal-surface-stage, var(--ui-chat-surface-background));',
  '}',
  `:root[data-shell='portal'] [${PILL_ATTR}] {`,
  '  position: fixed;',
  '  top: 0.625rem;',
  '  left: 50%;',
  '  z-index: 70;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  gap: 0.375rem;',
  '  padding: 0.25rem 0.625rem;',
  '  border-radius: 999px;',
  '  border: 1px solid var(--portal-stroke-floating, var(--ui-stroke-secondary));',
  '  background-color: var(--portal-surface-elevated, var(--ui-bg-tertiary));',
  '  color: var(--ui-text-secondary);',
  '  font-size: 0.6875rem;',
  '  font-weight: 500;',
  '  line-height: 1.4;',
  '  white-space: nowrap;',
  '  pointer-events: none;',
  '  user-select: none;',
  '  -webkit-app-region: no-drag;',
  '  box-shadow: var(--portal-shadow-floating, 0 4px 16px rgb(0 0 0 / 0.2));',
  '  transform: translateX(-50%);',
  '  animation: veneer-nc-veil 120ms ease-out;',
  '}',
  `:root[data-shell='portal'] [${PILL_ATTR}]::before {`,
  '  content: "";',
  '  flex: none;',
  '  width: 0.625rem;',
  '  height: 0.625rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.7;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  `  :root[data-shell='portal'] [${PENDING_ATTR}]::after,`,
  `  :root[data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}],`,
  `  :root[data-shell='portal'] [${PILL_ATTR}]::before,`,
  `  :root[data-shell='portal'] [${PILL_ATTR}] {`,
  '    animation: none;',
  '  }',
  '}',
  `:root[data-renderer-animations-paused] [${PENDING_ATTR}]::after,`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}],`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${PILL_ATTR}]::before,`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${PILL_ATTR}] {`,
  '  animation: none;',
  '}'
].join('\n')

// ── i18n ─────────────────────────────────────────────────────────────────
// `ghost` must equal the Portal draft placeholder core paints in the active
// locale (`i18n/redesign/*.ts` `sidebar.row.untitledPlaceholder`), because
// draftTabActive compares the active tab's label against it. The veneer shell
// registers every locale a module declares, so all bundled locales are carried
// here. The waiting pill stays zh/en (other locales fall back to en).

const MESSAGES = {
  zh: { ghost: '无标题对话', waiting: '正在打开新对话…' },
  en: { ghost: 'Untitled chat', waiting: 'Opening new chat…' },
  'zh-hant': { ghost: '未命名對話' },
  ja: { ghost: '無題のチャット' },
  ar: { ghost: 'محادثة بلا عنوان' },
  ru: { ghost: 'Чат без названия' },
  fr: { ghost: 'Discussion sans titre' },
  de: { ghost: 'Unbenannter Chat' },
  es: { ghost: 'Chat sin título' }
}

const FALLBACK_STRINGS = { ghost: '无标题对话', waiting: '正在打开新对话…' }

let i18nRef = null
let i18nOwner = null

/** Static DOM copy (the ghost label) has no React hook: use the module translator. */
function translate(key) {
  const runtime = i18nRef
  const fullKey = `${I18N_NS}.${key}`

  if (runtime && typeof runtime.t === 'function') {
    try {
      const out = runtime.t(fullKey)

      if (typeof out === 'string' && out && out !== fullKey && out !== key) {
        return out
      }
    } catch (error) {
      // fall through to the built-in copy
    }
  }

  const lang =
    typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.getAttribute === 'function'
      ? String(document.documentElement.getAttribute('lang') || '')
      : ''
  const bundle = lang && !/^zh/i.test(lang) ? MESSAGES.en : FALLBACK_STRINGS

  return bundle[key] || FALLBACK_STRINGS[key] || key
}

export default {
  id: ID,
  name: 'New chat feedback',
  description:
    'Instant feedback on New chat clicks (sidebar, project +, tab-strip +): button spinner, then a ghost tab, an opaque cover over the current chat and an "Opening new chat…" pill until the real tab lands.',
  messages: MESSAGES,
  register(ctx) {
    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    if (typeof document === 'undefined') {
      return
    }

    // One element id, content rewritten on every register(): a hot reload
    // replaces the rules in place instead of stacking a second <style>.
    let style = document.getElementById(STYLE_ID)

    if (!style) {
      style = document.createElement('style')
      style.id = STYLE_ID
      document.head.appendChild(style)
    }

    style.textContent = CSS

    /** The pending click: `{ btn, clicked, ghost, grace, leash, pill, seen, panes, alerts, route, inerted, timers, wasDraft, draftFront }`. */
    let session = null
    let observer = null
    let routeFrame = 0

    const stopRouteWatch = () => {
      if (routeFrame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(routeFrame)
      }

      routeFrame = 0
    }

    const startRouteWatch = () => {
      if (routeFrame || typeof requestAnimationFrame !== 'function') {
        return
      }

      const tick = () => {
        routeFrame = 0

        if (!session || !session.clicked) {
          return
        }

        watch()

        if (session && session.clicked) {
          routeFrame = requestAnimationFrame(tick)
        }
      }

      routeFrame = requestAnimationFrame(tick)
    }

    /** NEW_CHAT_ROUTE is '/' (core keeps a new-chat draft on the root route). */
    const onNewChatRoute = () => {
      if (typeof window === 'undefined' || !window.location) {
        return false
      }

      const { hash, pathname } = window.location
      const raw = hash && hash !== '#' ? hash.replace(/^#/, '') : pathname || ''
      const path = (raw.split(/[?#]/)[0] || '/').replace(/\/+$/, '') || '/'

      return path === '/'
    }

    /** The whole routed location: any navigation (opening another chat, a page)
     *  means the click's screen is gone, so the pending presentation ends. */
    const locationKey = () => {
      if (typeof window === 'undefined' || !window.location) {
        return ''
      }

      const { hash, pathname, search } = window.location

      return `${pathname || ''}${search || ''}${hash || ''}`
    }

    /** The module targets portal-shell chrome only; the classic shell stays stock. */
    const portalShell = () =>
      Boolean(document.documentElement) &&
      typeof document.documentElement.getAttribute === 'function' &&
      document.documentElement.getAttribute('data-shell') === 'portal'

    /** A New-chat button's identity within its selector: its aria-label (the project's name) + group name. */
    const entryKey = btn => {
      const aria = btn && typeof btn.getAttribute === 'function' ? String(btn.getAttribute('aria-label') || '') : ''
      const group = btn && typeof btn.closest === 'function' ? btn.closest('[data-slot="portal-project-group"]') : null
      const name = group && typeof group.querySelector === 'function' ? group.querySelector('.portal-project-name') : null

      return `${aria}|${name ? String(name.textContent || '').trim() : ''}`
    }

    /** The strip's own "+" inside the tablist the new chat lands in. */
    const findStripPlus = () => {
      const list = targetTablist()

      if (!list || !list.children || typeof list.children.length !== 'number') {
        return null
      }

      for (let i = 0; i < list.children.length; i += 1) {
        const child = list.children[i]

        if (!child || child.tagName !== 'SPAN' || typeof child.querySelector !== 'function') {
          continue
        }

        // A span-wrapped tab is not the strip "+".
        if (typeof child.hasAttribute === 'function' && (child.hasAttribute('data-tree-tab') || child.hasAttribute('data-slot'))) {
          continue
        }

        const btn = child.querySelector('button')

        if (btn) {
          return btn
        }
      }

      return null
    }

    const alertNodes = () =>
      typeof document.querySelectorAll === 'function' ? document.querySelectorAll('[role="alert"]') : []

    /** Core answers a failed create with an error toast (role=alert): only a toast
     *  node that was NOT up at the click is new (a dismissed old toast must not mask it). */
    const hasNewAlert = () => {
      if (!session || !session.alerts) {
        return false
      }

      for (const node of alertNodes()) {
        if (!session.alerts.has(node)) {
          return true
        }
      }

      return false
    }

    const sessionTabIds = () => {
      const ids = []

      if (typeof document.querySelectorAll !== 'function') {
        return ids
      }

      for (const tab of document.querySelectorAll(TAB_SEL)) {
        const id = String(tab.getAttribute('data-tree-tab') || '')

        if (id.indexOf(SESSION_PREFIX) === 0) {
          ids.push(id)
        }
      }

      return ids
    }

    /** The strip tab marked active (`data-active` on PaneTab, `aria-selected` as the twin). */
    const activeTab = list => {
      if (!list || typeof list.querySelectorAll !== 'function') {
        return null
      }

      for (const tab of list.querySelectorAll(TAB_SEL)) {
        if (
          tab &&
          typeof tab.getAttribute === 'function' &&
          (tab.getAttribute('data-active') === 'true' || tab.getAttribute('aria-selected') === 'true')
        ) {
          return tab
        }
      }

      return null
    }

    /** A chat column's active pane, keyed by zone. A new chat landing switches it
     *  even when the strip renders compact tabs (no `data-tree-tab` node). */
    const zonePaneSig = () => {
      const sig = []

      if (typeof document.querySelectorAll !== 'function') {
        return sig
      }

      for (const zone of document.querySelectorAll(ZONE_SEL)) {
        if (!zone || typeof zone.getAttribute !== 'function' || typeof zone.querySelector !== 'function') {
          continue
        }

        // Keep-alive pane hosts also carry data-tree-group, but never the zone's
        // active pane: skip them instead of walking every hosted pane.
        if (typeof zone.hasAttribute === 'function' && zone.hasAttribute('data-pane-host')) {
          continue
        }

        let chatZone = Boolean(zone.querySelector(SURFACE_SEL) || zone.querySelector(WORKSPACE_TAB_SEL))

        if (!chatZone && typeof zone.querySelectorAll === 'function') {
          for (const tab of zone.querySelectorAll(TAB_SEL)) {
            if (
              tab &&
              typeof tab.getAttribute === 'function' &&
              String(tab.getAttribute('data-tree-tab') || '').indexOf(SESSION_PREFIX) === 0
            ) {
              chatZone = true

              break
            }
          }
        }

        const pane = chatZone ? String(zone.getAttribute('data-zone-pane') || '') : ''

        if (pane) {
          sig.push(`${String(zone.getAttribute('data-tree-group') || '')}=${pane}`)
        }
      }

      return sig
    }

    /** The strip "+" sits on an untitled draft tab: core fronts that draft instead
     *  of creating one (no new tab, no pane switch, no route). The ghost label and
     *  core's Portal draft placeholder are the same localized copy. */
    const draftTabActive = btn => {
      const list = btn && typeof btn.closest === 'function' ? btn.closest(TABLIST_SEL) : null
      const tab = activeTab(list)

      if (!tab) {
        return false
      }

      const id = String(tab.getAttribute('data-tree-tab') || '')

      if (id !== 'workspace' && id.indexOf(SESSION_PREFIX) !== 0) {
        return false
      }

      const placeholder = translate('ghost').trim()

      if (!placeholder) {
        return false
      }

      const label = typeof tab.querySelector === 'function' ? tab.querySelector(LABEL_SEL) : null
      const text = String(label ? label.textContent : tab.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()

      return text === placeholder
    }

    /** The tablist a new chat tab lands in: the strip hosting the workspace stack. */
    const targetTablist = () => {
      if (typeof document.querySelectorAll !== 'function') {
        return null
      }

      const strips = document.querySelectorAll(STRIP_SEL)

      for (const strip of strips) {
        if (typeof strip.querySelector !== 'function' || !strip.querySelector(WORKSPACE_TAB_SEL)) {
          continue
        }

        const list = strip.querySelector(TABLIST_SEL)

        if (list) {
          return list
        }
      }

      // A tile docked away from the workspace, or a strip whose workspace tab is
      // hidden: the strip whose active tab is a conversation tile.
      for (const strip of strips) {
        if (typeof strip.querySelector !== 'function' || typeof strip.querySelectorAll !== 'function') {
          continue
        }

        let activeSession = false

        for (const tab of strip.querySelectorAll(TAB_SEL)) {
          const id = String(tab.getAttribute('data-tree-tab') || '')

          if (id.indexOf(SESSION_PREFIX) === 0 && tab.getAttribute('data-active') === 'true') {
            activeSession = true

            break
          }
        }

        const list = activeSession ? strip.querySelector(TABLIST_SEL) : null

        if (list) {
          return list
        }
      }

      return null
    }

    const makeGhost = () => {
      const ghost = document.createElement('div')
      ghost.setAttribute(GHOST_ATTR, '')
      ghost.setAttribute('aria-hidden', 'true')

      const spin = document.createElement('span')
      spin.setAttribute(SPIN_ATTR, '')
      ghost.appendChild(spin)

      const label = document.createElement('span')
      label.setAttribute(LABEL_ATTR, '')
      label.textContent = translate('ghost')
      ghost.appendChild(label)

      return ghost
    }

    const ensureGhost = () => {
      if (!session || !session.clicked || !portalShell()) {
        return
      }

      if (session.ghost && session.ghost.parentNode) {
        return
      }

      const list = targetTablist()

      if (!list) {
        return
      }

      if (!session.ghost) {
        session.ghost = makeGhost()
      }

      list.appendChild(session.ghost)
    }

    /**
     * The rest of the waiting presentation: the root attribute that veils
     * every chat surface, and the "Opening new chat…" pill on <body> (body is
     * outside React's tree, so commits cannot drop the pill).
     */
    const ensureWaiting = () => {
      if (!session || !session.clicked || !portalShell()) {
        return
      }

      const root = document.documentElement

      if (root && typeof root.setAttribute === 'function' && !root.hasAttribute(WAIT_ATTR)) {
        root.setAttribute(WAIT_ATTR, '')
      }

      // The cover only blocks pointers (CSS); take each covered chat out of the
      // tab order too, so keystrokes cannot reach its hidden composer. Record
      // only nodes WE made inert: a core-owned inert is never removed on reset.
      if (!Array.isArray(session.inerted)) {
        session.inerted = []
      }

      if (typeof document.querySelectorAll === 'function') {
        for (const el of document.querySelectorAll(SURFACE_SEL)) {
          if (!el || session.inerted.includes(el)) {
            continue
          }

          if (typeof el.hasAttribute !== 'function' || typeof el.setAttribute !== 'function') {
            continue
          }

          if (el.hasAttribute('inert')) {
            continue
          }

          el.setAttribute('inert', '')
          session.inerted.push(el)
        }
      }

      if (session.pill && session.pill.parentNode) {
        return
      }

      const host = document.body || document.documentElement

      if (!host || typeof host.appendChild !== 'function') {
        return
      }

      if (!session.pill) {
        const pill = document.createElement('div')

        pill.setAttribute(PILL_ATTR, '')
        pill.setAttribute('aria-hidden', 'true')
        pill.textContent = translate('waiting')
        session.pill = pill
      }

      host.appendChild(session.pill)
    }

    const reset = () => {
      const current = session

      if (!current) {
        return
      }

      session = null
      stopRouteWatch()

      for (const cancel of current.timers) {
        try {
          if (typeof cancel === 'function') {
            cancel()
          }
        } catch (error) {
          // best-effort teardown
        }
      }

      if (current.ghost && typeof current.ghost.remove === 'function') {
        current.ghost.remove()
      }

      if (current.pill && typeof current.pill.remove === 'function') {
        current.pill.remove()
      }

      if (Array.isArray(current.inerted)) {
        for (const el of current.inerted) {
          try {
            if (el && typeof el.removeAttribute === 'function') {
              el.removeAttribute('inert')
            }
          } catch (error) {
            // best-effort teardown
          }
        }
      }

      const root = document.documentElement

      if (root && typeof root.removeAttribute === 'function') {
        root.removeAttribute(WAIT_ATTR)
      }

      if (current.btn && typeof current.btn.removeAttribute === 'function') {
        current.btn.removeAttribute(PENDING_ATTR)
      }
    }

    /**
     * The pending entry's button, re-resolved after a re-render: same selector
     * AND same identity (a bare querySelector would pick the first project
     * "+" in document order, i.e. a different project's row). The strip "+"
     * has no selector and is re-found structurally.
     */
    const findEntryButton = () => {
      if (session.sel === null) {
        return findStripPlus()
      }

      if (typeof document.querySelectorAll !== 'function') {
        return null
      }

      for (const btn of document.querySelectorAll(session.sel)) {
        if (entryKey(btn) === session.ident) {
          return btn
        }
      }

      return null
    }

    /** A re-render can replace an entry's button under a pending click. */
    const keepRow = () => {
      if (!session || !session.btn || session.btn.isConnected !== false) {
        return
      }

      const fresh = findEntryButton()

      if (!fresh) {
        return
      }

      session.btn = fresh

      if (typeof fresh.setAttribute === 'function') {
        fresh.setAttribute(PENDING_ATTR, '')
      }
    }

    const arm = (btn, sel) => {
      if (session) {
        return
      }

      session = { btn, sel: sel === undefined ? BTN_SEL : sel, ident: entryKey(btn), alerts: null, clicked: false, draftFront: false, ghost: null, grace: false, inerted: [], leash: null, panes: '', pill: null, route: '', seen: null, timers: [], wasDraft: false }

      if (btn && typeof btn.setAttribute === 'function') {
        btn.setAttribute(PENDING_ATTR, '')
      }

      // A press that never becomes a click (dragged off the row) must not leave
      // the spinner behind.
      session.leash = ctx.setTimeout(() => {
        if (session && !session.clicked) {
          reset()
        }
      }, PRESS_MS)

      if (typeof session.leash === 'function') {
        session.timers.push(session.leash)
      }
    }

    const arrived = () => {
      if (!session || !session.seen) {
        return false
      }

      // Any navigation since the click (new draft route, another chat, a page)
      // means the screen the click asked to leave is already gone.
      if (locationKey() !== session.route) {
        return true
      }

      for (const id of sessionTabIds()) {
        if (!session.seen.has(id)) {
          return true
        }
      }

      return zonePaneSig().join('\n') !== session.panes
    }

    const startClick = (btn, sel, event) => {
      if (session && !session.clicked && !sameEntry({ btn, sel })) {
        reset()
      }

      if (!session) {
        arm(btn, sel)
      }

      if (!session || session.clicked) {
        return
      }

      session.clicked = true
      session.route = locationKey()
      startRouteWatch()
      session.wasDraft = onNewChatRoute()
      session.seen = new Set(sessionTabIds())
      session.panes = zonePaneSig().join('\n')
      session.alerts = new Set(alertNodes())
      session.draftFront = session.sel === null && draftTabActive(btn)

      // An unmodified click while the route already names a draft cannot stack a
      // tab (core's newChatOpensNewTab needs mainChatOccupied): it is the local
      // draft reset, which lands in a frame or two — no spinner or ghost to keep.
      // A ⌘/⌃-click still stacks, so only the unmodified one stands down. The
      // tab-strip "+" has no `sel`, so it is never stood down here: the draft
      // tab case is `draftFront`, handled at the grace below.
      const modified = Boolean(event && (event.ctrlKey || event.metaKey))

      if (session.sel !== null && session.wasDraft && !modified) {
        reset()

        return
      }

      if (session.leash) {
        session.leash()
        session.leash = null
      }

      session.timers.push(
        ctx.setTimeout(() => {
          if (!session || !session.clicked) {
            return
          }

          // Re-check before painting: a tab that already landed inside the
          // grace, a route that already moved, or a strip "+" on an untitled
          // draft tab (core fronts it; no tab will arrive) paint nothing.
          if (arrived() || session.draftFront) {
            reset()

            return
          }

          session.grace = true
          ensureGhost()
          ensureWaiting()
        }, GRACE_MS)
      )
      session.timers.push(
        ctx.setTimeout(() => {
          if (session) {
            reset()
          }
        }, LIMIT_MS)
      )
    }

    /** The strip's own "+" (new chat tab): a button in a span directly under the tablist. */
    const stripNewTabButton = target => {
      if (!target || typeof target.closest !== 'function') {
        return null
      }

      const btn = target.closest('button')

      if (!btn) {
        return null
      }

      const wrap = btn.parentElement
      const list = wrap ? wrap.parentElement : null

      if (!wrap || !list || wrap.tagName !== 'SPAN' || typeof list.getAttribute !== 'function') {
        return null
      }

      if (list.getAttribute('role') !== 'tablist' || typeof list.closest !== 'function' || !list.closest(STRIP_SEL)) {
        return null
      }

      // A span-wrapped tab (now or later) is not the strip "+".
      if (wrap.hasAttribute('data-tree-tab') || wrap.hasAttribute('data-slot')) {
        return null
      }

      // tree-group picks the "+" action from the ACTIVE pane: a Browser
      // (preview-tile) pane's "+" mints another Browser tab, not a new chat.
      const active = activeTab(list)
      const activeId = active ? String(active.getAttribute('data-tree-tab') || '') : ''

      if (activeId.indexOf(PREVIEW_PREFIX) === 0) {
        return null
      }

      return btn
    }

    /**
     * The New-chat entry `target` sits in: the sidebar row
     * (`button.portal-new-session-main`), a project row's "+"
     * (`button.portal-project-new`), an empty project's New chat row
     * (`button.portal-project-empty-new`), or the tab-strip "+" (`sel` null —
     * it has no stable selector). Returns `{ btn, sel }`.
     */
    const matchedButton = target => {
      if (!target || typeof target.closest !== 'function' || !portalShell()) {
        return null
      }

      for (let i = 0; i < BTN_SELS.length; i += 1) {
        const btn = target.closest(BTN_SELS[i])

        if (btn) {
          return { btn, sel: BTN_SELS[i] }
        }
      }

      const plus = stripNewTabButton(target)

      return plus ? { btn: plus, sel: null } : null
    }

    /** Whether `hit` is the entry the pending click already started. */
    const sameEntry = hit => {
      if (!session || !session.btn) {
        return false
      }

      if (hit.btn === session.btn) {
        return true
      }

      if (session.btn.isConnected !== false || hit.sel !== session.sel) {
        return false
      }

      // The button was replaced by a re-render: match the entry it stands for.
      return hit.sel === null ? hit.btn === findStripPlus() : entryKey(hit.btn) === session.ident
    }

    const onDown = event => {
      if (event && typeof event.button === 'number' && event.button !== 0) {
        return
      }

      const hit = matchedButton(event && event.target)

      if (!hit) {
        return
      }

      // A press that never became a click (cancelled or dragged off) must not
      // hold the next entry's press hostage: the new entry re-arms from scratch.
      if (session && !session.clicked && !sameEntry(hit)) {
        reset()
      }

      arm(hit.btn, hit.sel)
    }

    const onRelease = event => {
      if (!session || session.clicked) {
        return
      }

      const hit = matchedButton(event && event.target)

      if (!hit || !sameEntry(hit)) {
        reset()
      }
    }

    const onClick = event => {
      const hit = matchedButton(event && event.target)

      if (!hit) {
        return
      }

      // A create for this entry is already in flight: swallow the repeat click in
      // the capture phase so core's onClick cannot mint a second "Untitled chat"
      // tab (the project "+" and the strip "+" are not single-flighted in core).
      if (session && session.clicked && sameEntry(hit)) {
        if (event) {
          if (typeof event.preventDefault === 'function') {
            event.preventDefault()
          }

          if (typeof event.stopPropagation === 'function') {
            event.stopPropagation()
          }

          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation()
          }
        }

        return
      }

      startClick(hit.btn, hit.sel, event)
    }

    // Idle: the observer callback returns on its first line (no DOM reads).
    // Pending: one small tab scan per mutation batch, only until the tab lands
    // (<= 8 s). The ghost is only kept in step once the grace has passed, so a
    // switch that settles inside 80 ms never shows one.
    const watch = () => {
      if (!session) {
        return
      }

      if (!portalShell()) {
        reset()

        return
      }

      keepRow()

      if (!session.clicked) {
        return
      }

      // Core answers a failed create with an error toast (role=alert): any
      // toast node that was not up at the click drops the pending state at
      // once, so the next click retries instead of being swallowed.
      if (hasNewAlert()) {
        reset()

        return
      }

      if (arrived()) {
        reset()

        return
      }

      if (session.grace) {
        ensureGhost()
        ensureWaiting()
      }
    }

    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(watch)
      observer.observe(document.documentElement || document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-shell', 'data-zone-pane']
      })
    }

    ctx.addEventListener(document, 'pointerdown', onDown, true)
    ctx.addEventListener(document, 'click', onClick, true)
    ctx.addEventListener(document, 'pointerup', onRelease, true)
    ctx.addEventListener(document, 'pointercancel', onRelease, true)

    const onRoute = () => {
      if (session && session.clicked) {
        watch()
      }
    }

    if (typeof window !== 'undefined') {
      ctx.addEventListener(window, 'hashchange', onRoute)
      ctx.addEventListener(window, 'popstate', onRoute)
    }

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        reset()
        observer?.disconnect()
        observer = null
        style.remove()
      })
    }
  }
}
