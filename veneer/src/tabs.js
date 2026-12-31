/**
 * tabs — one-click "close other conversation tabs" button on the chat tab strip.
 *
 * Pane tabs are core-rendered (`[data-zone-tabstrip]`, one `[data-tree-tab]` per
 * tab; PaneTab / PaneTabStrip in components/ui/pane-tab.tsx) and a tab strip has
 * no plugin contribution slot, so this module injects a glyph button as the
 * strip's trailing child — plain DOM + one MutationObserver, like its sibling
 * modules — and removes it on teardown.
 *
 * Click: every conversation tile tab (`session-tile:<storedId>`) that is NOT the
 * active tab of its strip gets its own close button clicked, i.e. the same ✕
 * path core uses (`closeTabPane` → `closeTreePane` → `requestCloseSessionTile`).
 * A BUSY tab is skipped: in the Portal shell a tab's lead mark paints
 * `[data-slot="session-status"][data-state]` (working / stalled / background /
 * delegating / needs-input = a live turn); the Classic shell paints a
 * `role="status"` dot whose only non-busy variant is the unread one (success
 * colour). Canonical Portal Bot Chat tabs carry neither marker (the lead is
 * the avatar button), so they expose no DOM busy signal and are treated as
 * busy. Tabs with no close button (uncloseable / hide-only / the narrow
 * window's compact picker) are skipped, and the `workspace` tab is never
 * touched.
 *
 * The button appears while its strip holds at least one inactive closeable
 * conversation tab, and is greyed out (disabled) while every one of them is
 * busy; it is kept its container's LAST child: React may drop or reorder foreign
 * children on a commit, the observer puts it back, and the order guard stops
 * the loop.
 *
 * Its container is the strip itself, except in the Portal shell on a zone whose
 * strip is followed by chrome of its own (the conversation bar: the 48px window-
 * drag square, then the chat-bar buttons). There the button rides the zone's
 * panel header, in the slot right in front of the first right-hand button, so it
 * sits beside that row instead of stopping 48px short of it; a header-hosted
 * button that outlives its strip is swept on the next paint.
 *
 * No core edit. Disable the module's switch to restore the stock strip.
 */

const ID = 'tabs'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'tabs'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'veneer-tabs-css'

/** Marks the injected button; also the stylesheet's selector. */
const BTN_ATTR = 'data-veneer-tabs'
const STRIP_SEL = '[data-zone-tabstrip]'
/** The zone's header row: the container the strip sits in (PaneTabStrip is its child). */
const HEADER_SEL = '[data-panel-header]'
/** Core's 48px window-drag square, the header child that follows the strip. */
const DRAG_HANDLE_ATTR = 'data-window-drag-handle'
const TAB_SEL = '[data-tree-tab]'
const CLOSE_SEL = '[data-slot="pane-tab-close"] button'
/** Portal shell: the tab lead's live/unread mark carries the resolved dot state. */
const STATUS_SEL = '[data-slot="session-status"][data-state]'
/** Classic shell: SessionStatusDot paints role="status" for every non-idle state. */
const CLASSIC_DOT_SEL = '[role="status"]'
/** Canonical Portal Bot Chat tabs: avatar lead, no busy marker in the DOM. */
const BOT_AVATAR_SEL = '[data-slot="chat-agent-tab-avatar"]'
/** Pane id prefix core gives every conversation tile tab (`TILE_PANE_PREFIX`). */
const SESSION_PREFIX = 'session-tile:'
/** `$sessionDotStateById` values that mean a live turn (background work included). */
const BUSY_STATES = ['working', 'stalled', 'background', 'delegating', 'needs-input']

/** Close-all glyph: two stacked tabs (front one carries the ✕), the same idea
 *  as core's context-menu `close-all` verb; fills ~3/4 of its 16-unit box so
 *  its optical size matches the neighbouring codicon strip buttons. */
const ICON =
  '<svg aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" viewBox="0 0 16 16">' +
  '<path d="M4.2 4.8V3.4a1.1 1.1 0 0 1 1.1-1.1h7.6a1.1 1.1 0 0 1 1.1 1.1v7.8a1.1 1.1 0 0 1-1.1 1.1h-1.4"/>' +
  '<rect height="10" rx="1.4" width="9" x="1.5" y="4.5"/>' +
  '<path d="M4.2 7.9l3.6 3.4M7.8 7.9l-3.6 3.4"/>' +
  '</svg>'

// Sized and skinned from core's own tokens so it reads as one of the strip's
// buttons: Classic mirrors the strip's PaneStripGlyph / CollapseButton (1.5rem
// tile, 4px radius, --ui-control-hover-background wash); the Portal shell
// mirrors `.portal-chrome-button` (1.75rem tile, --portal-radius-control,
// --portal-surface-chrome tile + hover/pressed wash, --portal-chrome-glyph).
const CSS = [
  `[${BTN_ATTR}] {`,
  '  display: inline-flex;',
  '  align-items: center;',
  '  justify-content: center;',
  '  flex: none;',
  '  align-self: center;',
  '  width: 1.5rem;',
  '  height: 1.5rem;',
  '  padding: 0;',
  '  border: 0;',
  '  border-radius: 4px;',
  '  background-color: transparent;',
  '  color: var(--ui-text-tertiary);',
  '  cursor: pointer;',
  '  -webkit-app-region: no-drag;',
  '}',
  `[${BTN_ATTR}]:hover:not(:disabled) {`,
  '  background-color: var(--ui-control-hover-background, transparent);',
  '  color: var(--ui-text-primary);',
  '}',
  `[${BTN_ATTR}]:disabled {`,
  '  opacity: 0.4;',
  '  cursor: default;',
  '}',
  `[${BTN_ATTR}]:focus-visible {`,
  '  outline: 2px solid var(--ui-accent);',
  '  outline-offset: -2px;',
  '}',
  `[${BTN_ATTR}] > svg {`,
  '  display: block;',
  '  width: 0.8125rem;',
  '  height: 0.8125rem;',
  '}',
  `:root[data-shell='portal'] [${BTN_ATTR}] {`,
  '  width: 1.75rem;',
  '  height: 1.75rem;',
  '  border-radius: var(--portal-radius-control, 3px);',
  '  background-color: var(--portal-surface-chrome);',
  '  color: var(--portal-text-chrome);',
  '}',
  `:root[data-shell='portal'] [${BTN_ATTR}]:hover:not(:disabled) {`,
  '  background-color: var(--portal-surface-chrome-hover);',
  '  color: var(--ui-text-secondary);',
  '}',
  `:root[data-shell='portal'] [${BTN_ATTR}]:active:not(:disabled) {`,
  '  background-color: var(--portal-surface-chrome-pressed);',
  '  color: var(--ui-text-primary);',
  '}',
  `:root[data-shell='portal'] [${BTN_ATTR}] > svg {`,
  '  width: var(--portal-chrome-glyph, 1.25rem);',
  '  height: var(--portal-chrome-glyph, 1.25rem);',
  '}',
  '@media (prefers-reduced-motion: no-preference) {',
  `  [${BTN_ATTR}] {`,
  '    transition: background-color 110ms ease-out, color 110ms ease-out, opacity 120ms ease-out, scale 100ms ease-out;',
  '  }',
  `  [${BTN_ATTR}]:active:enabled { scale: 0.94; }`,
  '}'
].join('\n')

// ── i18n ─────────────────────────────────────────────────────────────────
// Merged into the veneer bundle by the shell; the DOM button uses the module
// translator (no React hook there), with a zh fallback for an older host.

const MESSAGES = {
  zh: {
    closeOthers: '关闭其他对话标签',
    closeOthersHint: '正在运行或等待输入的标签会保留'
  },
  en: {
    closeOthers: 'Close other chat tabs',
    closeOthersHint: 'Tabs that are running or waiting for input stay open'
  }
}

const FALLBACK_STRINGS = {
  closeOthers: '关闭其他对话标签',
  closeOthersHint: '正在运行或等待输入的标签会保留'
}

let i18nRef = null
let i18nOwner = null

/** Static DOM copy (the injected button) has no React hook: use the module translator. */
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

const label = () => translate('closeOthers')
const tooltip = () => `${translate('closeOthers')} — ${translate('closeOthersHint')}`

// ── candidate selection ───────────────────────────────────────────────────

/** A tab's active state: PaneTab sets data-active from its `active` prop. */
function isActiveTab(tab) {
  if (!tab || typeof tab.getAttribute !== 'function') {
    return false
  }

  return tab.getAttribute('data-active') === 'true' || tab.getAttribute('aria-selected') === 'true'
}

/**
 * A busy tab is left alone. Portal: the lead mark's data-state names the dot
 * state. Classic: no data-state exists — any non-idle dot paints role=status,
 * and unread is the only non-busy one of those (painted with the success colour).
 * Canonical Bot Chat tabs carry neither marker: there is no DOM busy signal for
 * them, so they are treated as busy rather than risking core's close confirm.
 */
function isBusyTab(tab) {
  if (!tab || typeof tab.querySelector !== 'function') {
    return false
  }

  const status = tab.querySelector(STATUS_SEL)

  if (status) {
    return BUSY_STATES.indexOf(status.getAttribute('data-state')) !== -1
  }

  const dot = tab.querySelector(CLASSIC_DOT_SEL)

  if (!dot) {
    return Boolean(tab.querySelector(BOT_AVATAR_SEL))
  }

  const cls = String(dot.getAttribute('class') || '')

  return cls.indexOf('ui-success') === -1
}

function closeButtonFor(tab) {
  if (!tab || typeof tab.querySelector !== 'function') {
    return null
  }

  return tab.querySelector(CLOSE_SEL)
}

/**
 * Non-active conversation tile tabs in `root` that carry a close chip: the
 * workspace tab, plugins, terminal tabs and hide-only chrome are never in this
 * set. Each entry keeps its busy flag so the button can stay visible but
 * disabled while every inactive tab is working.
 */
function inactiveSessionTabs(root) {
  const out = []

  if (!root || typeof root.querySelectorAll !== 'function') {
    return out
  }

  for (const tab of root.querySelectorAll(TAB_SEL)) {
    const paneId = String(tab.getAttribute('data-tree-tab') || '')

    if (!paneId.startsWith(SESSION_PREFIX) || isActiveTab(tab)) {
      continue
    }

    const close = closeButtonFor(tab)

    if (close) {
      out.push({ close, busy: isBusyTab(tab) })
    }
  }

  return out
}

/**
 * The close buttons a click would fire, under `root` (a strip or the document).
 * The active tab of each strip and busy tabs are skipped, and a tab without a
 * close button can't be closed this way.
 */
function targetsIn(root) {
  const out = []

  for (const entry of inactiveSessionTabs(root)) {
    if (!entry.busy) {
      out.push(entry.close)
    }
  }

  return out
}

/** Snapshot first (closing mutates the strip), then click each remaining ✕. */
function closeTargets(root) {
  const targets = targetsIn(root)
  let closed = 0

  for (const close of targets) {
    if (typeof close.isConnected === 'boolean' && !close.isConnected) {
      continue
    }

    try {
      close.click()
      closed += 1
    } catch (error) {
      // best-effort: one dead node must not stop the rest
    }
  }

  return closed
}

// ── button ────────────────────────────────────────────────────────────────

/** Which strip an injected button acts on: a header-hosted button no longer
 *  sits inside its strip, so `closest` cannot find it at click time. */
const btnOwner = new WeakMap()

function createButton() {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.setAttribute(BTN_ATTR, '')
  // A module-owned constant literal (no variable, no user/DOM data enters this string).
  btn.innerHTML = ICON

  // The strip starts pane drags / tab selection on pointerdown; a plain press
  // on this button must stay a click (native listener: runs before the app's
  // root-delegated handlers).
  btn.addEventListener('pointerdown', event => event.stopPropagation())
  btn.addEventListener('click', event => {
    event.preventDefault()
    event.stopPropagation()
    const strip =
      btnOwner.get(btn) ||
      (typeof btn.closest === 'function' ? btn.closest(STRIP_SEL) : btn.parentNode && btn.parentNode.closest?.(STRIP_SEL))
    closeTargets(strip || btn.parentNode || document)
  })

  return btn
}

function syncButtonText(btn) {
  const text = label()

  if (typeof btn.setAttribute === 'function') {
    if (btn.getAttribute('aria-label') !== text) {
      btn.setAttribute('aria-label', text)
    }
  } else {
    btn.setAttribute('aria-label', text)
  }

  const tip = tooltip()

  if (btn.title !== tip) {
    btn.title = tip
  }
}

/**
 * Where the button rides: the strip itself, or — in the Portal shell — the zone
 * header hosting the strip. There the strip is followed by core's own chrome:
 * the 48px window-drag square, then the chat bar's right-hand buttons — so a
 * strip-hosted button stops 48px short of that button row. The header slot right
 * in FRONT of the first right-hand button puts it beside them. Every other
 * strip ends its header (the side panel's tools ride the strip's own trailing).
 */
function containerFor(strip) {
  const root = typeof document !== 'undefined' && document.documentElement ? document.documentElement : null
  const portal = Boolean(root && typeof root.getAttribute === 'function' && root.getAttribute('data-shell') === 'portal')

  if (!portal || !strip || typeof strip.closest !== 'function') {
    return strip
  }

  return strip.closest(HEADER_SEL) || strip
}

/** The header child the button sits in front of: the first one after the strip
 *  that is neither the window-drag square nor the button itself.
 *  Null when the strip ends the header (append). */
function anchorFor(strip, btn) {
  const skip = node =>
    typeof node.hasAttribute === 'function' &&
    (node.hasAttribute(DRAG_HANDLE_ATTR) || node.hasAttribute(BTN_ATTR))
  let node = strip ? strip.nextElementSibling : null

  while (node && (node === btn || skip(node))) {
    node = node.nextElementSibling
  }

  return node || null
}

/** Hold the button in front of the right-hand button row (or last in the strip). */
function placeButton(container, btn, strip) {
  btnOwner.set(btn, strip)

  const anchor = container === strip ? null : anchorFor(strip, btn)

  if (btn.parentNode !== container || btn.nextElementSibling !== anchor) {
    container.insertBefore(btn, anchor)
  }
}

/** Enabled while at least one inactive tab is free; greyed out when all busy. */
function syncEnabled(btn, enabled) {
  if (btn.disabled !== !enabled) {
    btn.disabled = !enabled
  }

  if (enabled) {
    if (typeof btn.removeAttribute === 'function' && btn.hasAttribute('aria-disabled')) {
      btn.removeAttribute('aria-disabled')
    }

    return
  }

  if (btn.getAttribute('aria-disabled') !== 'true') {
    btn.setAttribute('aria-disabled', 'true')
  }
}

function paint() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return
  }

  for (const strip of document.querySelectorAll(STRIP_SEL)) {
    const inactive = inactiveSessionTabs(strip)
    const container = containerFor(strip)
    const existing = typeof container.querySelector === 'function' ? container.querySelector(`[${BTN_ATTR}]`) : null

    if (!inactive.length) {
      if (existing) {
        existing.remove()
      }

      continue
    }

    const btn = existing || createButton()
    syncButtonText(btn)
    syncEnabled(
      btn,
      inactive.some(entry => !entry.busy)
    )
    placeButton(container, btn, strip)
  }

  // A header-hosted button outlives the strip it acts on when that strip unmounts.
  for (const btn of document.querySelectorAll(`[${BTN_ATTR}]`)) {
    const strip = btnOwner.get(btn)

    if (strip === undefined || (typeof strip.isConnected === 'boolean' && !strip.isConnected)) {
      btnOwner.delete(btn)
      btn.remove()
    }
  }
}

// ── observer ──────────────────────────────────────────────────────────────
// The strip is re-rendered on every tab change and transcript deltas never
// touch it, so the body-wide observer filters each batch down to strip work
// before painting: an attribute inside a strip, a mutation inside a strip, or
// an ADDED node that brings a strip (removed subtrees are never walked).
//
// attributeFilter is narrowed for noise, but must cover every in-place state
// flip a strip can carry: data-active / data-state for pane tabs and Portal
// status marks, plus role / class / aria-hidden because Classic's
// SessionStatusDot is a React-updated span whose busy flip only mutates those
// attributes on the same node (no childList, no data-*).

function insideStrip(node) {
  if (!node) {
    return false
  }

  const el = node.nodeType === 1 ? node : node.parentElement

  // The zone header counts too: in the Portal shell the button rides it.
  return Boolean(
    el && typeof el.closest === 'function' && (el.closest(STRIP_SEL) || el.closest(HEADER_SEL))
  )
}

function bringsStrip(node) {
  if (!node || node.nodeType !== 1) {
    return false
  }

  if (typeof node.matches === 'function' && node.matches(STRIP_SEL)) {
    return true
  }

  return node.childElementCount !== 0 && typeof node.querySelector === 'function' && Boolean(node.querySelector(STRIP_SEL))
}

function isRelevant(records) {
  for (const record of records) {
    if (insideStrip(record.target)) {
      return true
    }

    if (record.type === 'attributes') {
      continue
    }

    for (const node of record.addedNodes || []) {
      if (bringsStrip(node)) {
        return true
      }
    }
  }

  return false
}

export default {
  id: ID,
  name: 'Tab close others',
  description:
    'Adds a close-other-tabs button at the right end of the chat tab strip that closes every inactive conversation tab, skipping tabs that are running or waiting for input.',
  messages: MESSAGES,
  register(ctx) {
    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    if (typeof document === 'undefined') {
      return
    }

    // One element id, rewritten in place on every register(): a hot reload
    // replaces the rules instead of stacking a second <style>.
    let style = document.getElementById(STYLE_ID)

    if (!style) {
      style = document.createElement('style')
      style.id = STYLE_ID
      document.head.appendChild(style)
    }

    style.textContent = CSS

    let observer = null

    const tabsWatch = {
      subtree: true,
      childList: true,
      elementsOnly: true,
      attributes: true,
      attributeFilter: ['data-active', 'data-state', 'role', 'class', 'aria-hidden', 'aria-selected']
    }
    const onMutations = records => {
      if (isRelevant(records)) {
        paint()
      }
    }

    if (typeof ctx.observeMutations === 'function') {
      observer = { disconnect: ctx.observeMutations(onMutations, tabsWatch) }
    } else if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutations)
      observer.observe(document.documentElement || document.body, tabsWatch)
    }

    const offLocale = ctx.i18n?.onLocaleChange?.(paint)
    paint()

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        observer?.disconnect()
        observer = null
        if (typeof offLocale === 'function') {
          offLocale()
        }

        if (typeof document.querySelectorAll === 'function') {
          for (const btn of document.querySelectorAll(`[${BTN_ATTR}]`)) {
            btn.remove()
          }
        }

        style.remove()
      })
    }
  }
}
