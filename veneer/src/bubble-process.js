/**
 * Bubble process — keep the agent's intermediate process out of the transcript.
 *
 * While the agent works, the transcript shows every thought and tool call as
 * its own row under the bubble. This plugin hides those rows for the WHOLE
 * transcript, not only the running turn: core folds a settled turn away only
 * inside its response section, and a history window that starts mid-turn
 * renders its leading message with no fold at all, so a live-scoped rule
 * flashes the rows whenever the reader pages back. It also mounts one NEUTRAL
 * status row inside the live bubble: a steady square, a generic label
 * (处理中 / Writing the reply / a wait state — never a tool name, command or
 * preview text) and timers. Once the turn settles core folds the work into its
 * own "Worked for Xs" line; that line stays as a read-only time readout (its
 * handle is removed and the fold is kept shut), so no process row ever shows.
 *
 * Placement: a plugin-owned DOM node appended inside the live turn's last
 * `[data-slot="aui_assistant-message-content"]` (falling back to the turn pair
 * before any assistant message mounts) of the focused thread. A prompt sent
 * while a turn is running mounts a fresh pair that holds only its user bubble,
 * so the live pair is the newest one holding assistant markup — never blindly
 * the newest pair — and the status line stays on the running turn until the
 * new reply mounts its own content.
 *
 * Why DOM and not a slot: the SDK exposes no seam under the bubble
 * (`transcript.directives` needs the model to emit `::name{…}`), and core's
 * own status row is suppressed exactly while a tool call runs. A plugin-owned
 * node plus a MutationObserver that re-attaches it is the only way without
 * core edits.
 *
 * Data: host.state atoms + gateway events, same latch (the
 * gateway's `busy` drops between two tool calls; the turn is held by its own
 * live signals and closed after `settleMs` of silence). The focused chat
 * narrates from gateway events; other visible panes get a DOM-derived line.
 *
 * Cost: one deadline timer per close window while a turn is open, one 1s tick
 * while the line is mounted, and a debounced repaint on transcript mutations.
 * Plain ESM, loaded uncompiled; only @hermes/plugin-sdk, react and
 * react/jsx-runtime resolve.
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, host, usePluginI18n, useValue, Button, Input } from '@hermes/plugin-sdk'

const ID = 'bubble-process'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'process'

// ── i18n ─────────────────────────────────────────────────────────────────
// Strings live in this module's own bundles; the app's active locale picks
// one, re-rendering the settings page on a switch.

const MESSAGES = {
  zh: {
    settings: {
      intro: '按配置（profile）保存，保存后立即生效；恢复默认可随时退回。',
      toolRows: '隐藏工具调用行',
      coreRow: '隐藏核心的气泡下状态行',
      lineHeightPx: '行高度（px）',
      gapPx: '与正文的间距（px）',
      settleMs: '回合结束后收起延迟（ms）',
      range: (min, max) => `允许范围 ${min}–${max}，超出会被夹到边界`
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' },
    line: {
      working: '处理中',
      step: n => `第 ${n} 步`,
      stepTimer: n => `本步 ${n}s`
    },
    activity: {
      writing: '生成回复',
      summarizing: '整理上下文',
      waitingApproval: '等待批准',
      waitingReply: '等待你的回复',
      waitingConnection: '等待确认连接',
      waitingCredential: '等待填写凭据',
      waitingPermission: '等待确认权限',
      waitingCode: '等待验证码',
      waitingSignIn: '等待登录信息',
      waitingUnlock: '等待解锁'
    }
  },
  en: {
    settings: {
      intro: 'Saved per profile and applied immediately; Reset restores the defaults.',
      toolRows: 'Hide tool call rows',
      coreRow: "Hide core's activity row under the bubble",
      lineHeightPx: 'Line height (px)',
      gapPx: 'Gap below the text (px)',
      settleMs: 'Hold the line after the turn ends (ms)',
      range: (min, max) => `Range ${min}–${max}; out-of-range values are clamped`
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' },
    line: {
      working: 'Working',
      step: n => `Step ${n}`,
      stepTimer: n => `${n}s step`
    },
    activity: {
      writing: 'Writing the reply',
      summarizing: 'Summarizing the thread',
      waitingApproval: 'Waiting for approval',
      waitingReply: 'Waiting for your answer',
      waitingConnection: 'Waiting for connection approval',
      waitingCredential: 'Waiting for a credential',
      waitingPermission: 'Waiting for approval',
      waitingCode: 'Waiting for a code',
      waitingSignIn: 'Waiting for sign-in',
      waitingUnlock: 'Waiting to unlock'
    }
  }
}

let i18nRef = null
let i18nOwner = null

const resolveMessage = (locale, key) => {
  let node = locale

  for (const part of key.split('.')) {
    if (!node || typeof node !== 'object') {
      return undefined
    }

    node = node[part]
  }

  return node
}

// Without a plugin i18n runtime (older host / headless), an English host
// document gets the en bundle; no document keeps the neutral zh fallback.
const fallbackMessages = () => {
  if (typeof document !== 'undefined' && document && document.documentElement) {
    const lang =
      typeof document.documentElement.getAttribute === 'function'
        ? document.documentElement.getAttribute('lang')
        : ''

    if (typeof lang === 'string' && lang && !/^zh/i.test(lang)) {
      return MESSAGES.en
    }
  }

  return MESSAGES.zh
}

/** Static DOM copy (the status line, wait labels) has no React hook. */
function translate(key, ...args) {
  const runtime = i18nRef
  const fullKey = `${I18N_NS}.${key}`

  if (runtime && typeof runtime.t === 'function') {
    try {
      const out = runtime.t(fullKey, ...args)

      if (typeof out === 'string' && out && out !== fullKey && out !== key) {
        return out
      }
    } catch (error) {
      // fall through to the built-in copy
    }
  }

  const fallback = resolveMessage(fallbackMessages(), key)

  if (typeof fallback === 'function') {
    return fallback(...args)
  }

  return typeof fallback === 'string' ? fallback : key
}

const label = () => translate('line.working')

/**
 * What the turn is doing RIGHT NOW, derived from gateway events. Only neutral
 * states are ever written here ('' falls back to 处理中): a tool name, command,
 * path or preview is process detail this plugin exists to keep off screen.
 */
const $activity = atom('')

/**
 * Whether the turn is open. NOT the gateway's `busy`: that flag drops between
 * two tool calls, while a long tool runs, and across message boundaries. The
 * turn is held by its own live signals and closed after `settleMs` of silence.
 */
const $turn = atom(false)

/** Step counter for the turn (number of tool calls started). */
const $step = atom(0)

/** Start time of the tool call running now (0 when none is narrating). */
const $stepSince = atom(0)

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Edited on the Veneer settings page, persisted per profile. Read
// through a coercing reader: a hand-edited record must not poison the CSS.

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = {
  toolRows: true,
  coreRow: true,
  settleMs: 3000,
  lineHeightPx: 16,
  gapPx: 12
}
const SETTLE_MIN_MS = 500
const SETTLE_MAX_MS = 20000
const LINE_HEIGHT_MIN_PX = 16
const LINE_HEIGHT_MAX_PX = 64
const GAP_MIN_PX = 0
const GAP_MAX_PX = 48

const clampInt = (value, min, max, fallback) => {
  // '' / null / false are not "0": Number() turns them into a finite zero, so a
  // cleared input would silently persist the lower bound instead of the default.
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

const asBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)

let store = null

function readPrefs() {
  let raw = {}

  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (error) {
    console.warn('[bubble-process] prefs', error instanceof Error ? error.message : error)
  }

  return readPrefsFrom(raw)
}

/** `readPrefs`' coercion over an in-memory draft (the settings page's shape). */
function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}

  return {
    toolRows: asBool(source.toolRows, PREF_DEFAULTS.toolRows),
    coreRow: asBool(source.coreRow, PREF_DEFAULTS.coreRow),
    settleMs: clampInt(source.settleMs, SETTLE_MIN_MS, SETTLE_MAX_MS, PREF_DEFAULTS.settleMs),
    lineHeightPx: clampInt(source.lineHeightPx, LINE_HEIGHT_MIN_PX, LINE_HEIGHT_MAX_PX, PREF_DEFAULTS.lineHeightPx),
    gapPx: clampInt(source.gapPx, GAP_MIN_PX, GAP_MAX_PX, PREF_DEFAULTS.gapPx)
  }
}

/** Persist, clamped on the way IN as well as on the way out. */
function savePrefs(next) {
  const clean = readPrefsFrom(next)

  try {
    if (store) {
      store.set(PREF_KEY, clean)
    }
  } catch (error) {
    console.warn('[bubble-process] prefs save', error instanceof Error ? error.message : error)
  }

  $prefs.set(clean)

  return clean
}

const $prefs = atom(PREF_DEFAULTS)

const prefs = () => $prefs.get()

/** Debounce for the repaint when the transcript mutates mid-turn. */
const REPAINT_MS = 200

/** Attribute on the plugin-owned line node (CSS hook / diagnostics / tests). */
const LINE_ATTR = 'bubble-process-line'

/** Element id of the injected stylesheet. */
const STYLE_ID = 'bubble-process-css'

/** The transcript column — the one scope every transcript hide rule uses. */
const THREAD_SLOT = '[data-slot="thread"]'

/** Set on the line while its exit fade runs; the module detaches it when that is done. */
const LEAVING_ATTR = 'data-bp-leaving'
/** Exit fade duration (ms) — the CSS animation and the detach timer share it. */
const LINE_LEAVE_MS = 120

/**
 * The line's own look, aligned with core's scaffold rows and, under the Portal
 * (new) shell, with the redesigned live wait row: full ink at the quiet
 * opacity, 1rem glyph cell, arc spinner, brand-coloured tabular clock and the
 * paragraph rhythm under prose. Classic keeps the dither square.
 */
const lineCss = p => {
  const lineHeightPx = Number.isFinite(p?.lineHeightPx) ? p.lineHeightPx : 16
  const gapPx = Number.isFinite(p?.gapPx) ? p.gapPx : 12

  return (
    `[data-${LINE_ATTR}] {\n` +
    '  display: flex;\n' +
    '  width: 100%;\n' +
    '  align-items: center;\n' +
    '  gap: 0.375rem;\n' +
    `  margin-top: ${gapPx}px;\n` +
    `  min-height: ${lineHeightPx}px;\n` +
    '  padding: 0;\n' +
    '  color: var(--conversation-scaffold-text, var(--ui-text-secondary));\n' +
    '  font-size: var(--conversation-tool-font-size, 11px);\n' +
    '  line-height: var(--conversation-line-height, 1.5);\n' +
    '  white-space: nowrap;\n' +
    '  font-variant-numeric: tabular-nums;\n' +
    '  user-select: none;\n' +
    '  pointer-events: none;\n' +
    '  animation: bubble-process-line-in 140ms ease-out;\n' +
    '}\n' +
    `[data-${LINE_ATTR}] [data-bp-glyph-cell] {\n` +
  '  display: grid;\n' +
  '  width: 1rem;\n' +
  '  height: 1rem;\n' +
  '  flex: 0 0 auto;\n' +
  '  place-items: center;\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-glyph="dither"] {\n` +
  '  display: inline-block;\n' +
  '  width: 11px;\n' +
  '  height: 11px;\n' +
  '  border-radius: 2px;\n' +
  '  background: repeating-conic-gradient(currentColor 0% 25%, transparent 0% 50%) 0 0 / 0.125rem 0.125rem;\n' +
  '  color: var(--ui-accent);\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '  display: none;\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-timer] {\n` +
  '  flex: 0 0 auto;\n' +
  '  font-size: calc(0.625rem * var(--conversation-meta-scale, 1));\n' +
  '  color: var(--conversation-scaffold-meta, var(--ui-text-tertiary));\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-meta],\n` +
  `[data-${LINE_ATTR}] [data-bp-steptimer] {\n` +
  '  flex: 0 0 auto;\n' +
  '  font-size: calc(0.625rem * var(--conversation-meta-scale, 1));\n' +
  '  font-variant-numeric: tabular-nums;\n' +
  '  color: var(--conversation-scaffold-meta, var(--ui-text-tertiary));\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-meta]:empty,\n` +
  `[data-${LINE_ATTR}] [data-bp-steptimer]:empty {\n` +
  '  display: none;\n' +
  '}\n' +
  '@keyframes bubble-process-spin { to { transform: rotate(360deg); } }\n' +
  `:root[data-shell="portal"] [data-slot="aui_assistant-message-content"] > [data-${LINE_ATTR}],\n` +
  `:root[data-shell="portal"] [data-slot="aui_turn-pair"] > [data-${LINE_ATTR}] {\n` +
  '  --conversation-scaffold-text: var(--portal-text-primary);\n' +
  '  gap: 0.5rem;\n' +
  '  color: var(--portal-text-primary);\n' +
  '  font-weight: var(--portal-weight-regular, 400);\n' +
  '  opacity: var(--portal-text-quiet-opacity, 0.64);\n' +
  '  transition: opacity 120ms ease-out;\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-slot="aui_assistant-message-content"] > [data-${LINE_ATTR}]:is(:hover, :has(:focus-visible)),\n` +
  `:root[data-shell="portal"] [data-slot="aui_turn-pair"] > [data-${LINE_ATTR}]:hover {\n` +
  '  opacity: 1;\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-slot="aui_assistant-message-content"] > :is([data-tool-group], [data-tool-row]) + [data-${LINE_ATTR}] {\n` +
  '  padding-inline-start: 1rem;\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-${LINE_ATTR}] [data-bp-glyph="dither"] {\n` +
  '  display: none;\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '  display: block;\n' +
  '  width: 0.875rem;\n' +
  '  height: 0.875rem;\n' +
  '  flex: 0 0 auto;\n' +
  '  color: var(--portal-text-brand, var(--ui-accent));\n' +
  '  transform-origin: 50% 50%;\n' +
  '  animation: bubble-process-spin var(--portal-motion-spin, 1200ms) linear infinite;\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-${LINE_ATTR}] [data-bp-timer] {\n` +
  '  font-family: var(--portal-font-signal, inherit);\n' +
  '  font-size: var(--portal-type-meta-size, 0.75rem);\n' +
  '  color: var(--portal-text-brand, var(--ui-accent));\n' +
  '}\n' +
  `:root[data-shell="portal"] [data-${LINE_ATTR}] :is([data-bp-meta], [data-bp-steptimer]) {\n` +
  '  font-family: var(--portal-font-signal, inherit);\n' +
  '  font-size: var(--portal-type-meta-size, 0.75rem);\n' +
  '}\n' +
  '@keyframes bubble-process-line-in { from { opacity: 0; translate: 0 4px; } }\n' +
  '@keyframes bubble-process-line-out { to { opacity: 0; translate: 0 2px; } }\n' +
  `[data-${LINE_ATTR}][${LEAVING_ATTR}] {\n` +
  `  animation: bubble-process-line-out ${LINE_LEAVE_MS}ms ease-in forwards;\n` +
  '}\n' +
  '@media (prefers-reduced-motion: reduce) {\n' +
  `  [data-${LINE_ATTR}],\n` +
  `  [data-${LINE_ATTR}][${LEAVING_ATTR}] {\n` +
  '    animation: none;\n' +
  '  }\n' +
  `  :root[data-shell="portal"] [data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '    animation: none;\n' +
  '  }\n' +
  '}\n' +
  `:root[data-renderer-animations-paused] [data-${LINE_ATTR}],\n` +
  `:root[data-renderer-animations-paused] [data-${LINE_ATTR}][${LEAVING_ATTR}],\n` +
  `:root[data-renderer-animations-paused] [data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '  animation: none !important;\n' +
  '}\n'
  )
}

const buildCss = p => {
  let css = ''

  // Scoped to the transcript column, not to the running turn: a settled turn
  // folds its rows only inside a response section, and a history window whose
  // first message lands mid-turn renders them with no fold at all (the rows
  // flash while paging back). The `[data-slot="thread"]` scope keeps other
  // surfaces that reuse the tool-block slot (the agents fleet view) intact;
  // approval / clarify / artifact cards are other slots and stay.
  if (p.toolRows) {
    css += `${THREAD_SLOT} [data-slot="tool-block"] { display: none !important; }\n`
  }

  // Core's under-bubble status row and the pre-first-token loading row are the
  // second narrator of the same wait; the plugin's line replaces them.
  if (p.coreRow) {
    css +=
      `${THREAD_SLOT} [data-slot="aui_turn-activity"],\n` +
      `${THREAD_SLOT} [data-slot="aui_response-loading"] { display: none !important; }\n`
  }

  // Reasoning rows never show, at any time, whatever the prefs say.
  css +=
    `${THREAD_SLOT} [data-slot="aui_thinking-disclosure"],\n` +
    `${THREAD_SLOT} [data-slot="aui_thinking-snippet"] { display: none !important; }\n`

  // A settled turn folds into one "Worked for Xs" line. Keep its time readout
  // visible, but drop the handle: the line is read-only and blockWorkFoldToggle
  // swallows a keyboard activation, so the process never unfolds. Scoped like
  // the hides above, so no other surface loses its own fold.
  css +=
    `${THREAD_SLOT} [data-slot="aui_turn-work-summary"] { pointer-events: none; cursor: default; }\n` +
    `${THREAD_SLOT} [data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"] > span:last-child { display: none !important; }\n`

  return css + lineCss(p)
}

/** The SDK re-exports nanostores' own `atom`, whose `set` skips an identical value. */
const setActivityAtom = next => $activity.set(next)

/** Portal (new UI) live glyph: the same arc spinner core's wait row draws. */
function makeSpinGlyph() {
  if (typeof document.createElementNS !== 'function') {
    return null
  }

  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('data-bp-glyph', 'spin')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('viewBox', '0 0 10 10')

  const ring = document.createElementNS(ns, 'circle')
  ring.setAttribute('cx', '5')
  ring.setAttribute('cy', '5')
  ring.setAttribute('r', '4')
  ring.setAttribute('fill', 'none')
  ring.setAttribute('stroke', 'currentColor')
  ring.setAttribute('stroke-opacity', '0.25')
  ring.setAttribute('stroke-width', '1.6')

  const arc = document.createElementNS(ns, 'path')
  arc.setAttribute('d', 'M5 1a4 4 0 0 1 4 4')
  arc.setAttribute('fill', 'none')
  arc.setAttribute('stroke', 'currentColor')
  arc.setAttribute('stroke-linecap', 'round')
  arc.setAttribute('stroke-width', '1.6')

  svg.append(ring, arc)

  return svg
}

function makeLine() {
  const el = document.createElement('div')
  el.setAttribute(`data-${LINE_ATTR}`, '')
  // Core's scaffold fade/hover-lift selector keys on this mark.
  el.setAttribute('data-conversation-scaffold', '')
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')

  const glyphCell = document.createElement('span')
  glyphCell.setAttribute('data-bp-glyph-cell', '')
  glyphCell.setAttribute('aria-hidden', 'true')

  const box = document.createElement('span')
  box.setAttribute('data-bp-glyph', 'dither')
  glyphCell.appendChild(box)

  const spin = makeSpinGlyph()
  if (spin) {
    glyphCell.appendChild(spin)
  }

  const labelEl = document.createElement('span')
  labelEl.setAttribute('data-bp-label', '')

  const stepEl = document.createElement('span')
  stepEl.setAttribute('data-bp-meta', '')

  const stepTimerEl = document.createElement('span')
  stepTimerEl.setAttribute('data-bp-steptimer', '')
  stepTimerEl.setAttribute('aria-hidden', 'true')

  const timerEl = document.createElement('span')
  timerEl.setAttribute('data-bp-timer', '')
  timerEl.setAttribute('aria-hidden', 'true')

  el.append(glyphCell, labelEl, stepEl, stepTimerEl, timerEl)

  return { el, label: labelEl, step: stepEl, stepTimer: stepTimerEl, timer: timerEl }
}

function turnSeconds(since) {
  if (!since) {
    return 0
  }

  return Math.max(0, Math.floor((Date.now() - since) / 1000))
}

// ── settings block (rendered on the Veneer settings page) ────────────────
// A LOCAL draft, written on Save: per-keystroke writes would push half-typed
// numbers into live rules.
const HINT_STYLE = { fontSize: 11, color: 'var(--ui-text-tertiary)', lineHeight: 1.5 }
const FIELD_LABEL_STYLE = { fontSize: 12, fontWeight: 500 }
const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: 4 }
const CHECK_ROW_STYLE = { display: 'flex', alignItems: 'center', gap: 8 }
const CHECKBOX_STYLE = { width: 14, height: 14, flex: '0 0 auto' }

function SettingsPage() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`${I18N_NS}.${key}`, ...args)
  const settings = useValue($prefs)
  const [draft, setDraft] = useState(settings)
  useEffect(() => {
    setDraft(settings)
  }, [settings])
  const set = key => event => setDraft(previous => ({ ...previous, [key]: event.target.value }))
  const toggle = key => event => setDraft(previous => ({ ...previous, [key]: event.target.checked }))
  const checkbox = (key, text) =>
    jsxs('label', {
      style: CHECK_ROW_STYLE,
      children: [
        jsx('input', {
          type: 'checkbox',
          checked: Boolean(draft[key]),
          onChange: toggle(key),
          style: CHECKBOX_STYLE
        }),
        jsx('span', { style: FIELD_LABEL_STYLE, children: text })
      ]
    })
  const number = (key, text, min, max) =>
    jsxs('label', {
      style: FIELD_STYLE,
      children: [
        jsx('span', { style: FIELD_LABEL_STYLE, children: text }),
        jsx(Input, { type: 'number', min, max, value: draft[key], onChange: set(key) }),
        jsx('span', {
          style: HINT_STYLE,
          children: t('settings.range', min, max)
        })
      ]
    })

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 },
    children: [
      jsx('div', {
        style: HINT_STYLE,
        children: t('settings.intro')
      }),
      checkbox('toolRows', t('settings.toolRows')),
      checkbox('coreRow', t('settings.coreRow')),
      number(
        'lineHeightPx',
        t('settings.lineHeightPx'),
        LINE_HEIGHT_MIN_PX,
        LINE_HEIGHT_MAX_PX
      ),
      number(
        'gapPx',
        t('settings.gapPx'),
        GAP_MIN_PX,
        GAP_MAX_PX
      ),
      number(
        'settleMs',
        t('settings.settleMs'),
        SETTLE_MIN_MS,
        SETTLE_MAX_MS
      ),
      jsxs('div', {
        style: { display: 'flex', gap: 8, paddingTop: 4 },
        children: [
          jsx(Button, {
            size: 'sm',
            onClick: () => {
              setDraft(savePrefs(draft))
              host.notify({ kind: 'success', message: t('toast.saved') })
            },
            children: t('button.save')
          }),
          jsx(Button, {
            size: 'sm',
            variant: 'secondary',
            onClick: () => setDraft(savePrefs(PREF_DEFAULTS)),
            children: t('button.reset')
          })
        ]
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Bubble process',
  description: 'Hides tool + reasoning rows across the transcript and mounts one neutral status line (timers only) under the live bubble; the settled work line stays a read-only time readout.',
  messages: MESSAGES,
  settings: SettingsPage,
  register(ctx) {
    store = ctx.storage

    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    $prefs.set(readPrefs())

    let styleEl = null
    let unsubscribePrefs = null
    let disposed = false
    let line = null
    // Whether `line` is intended to be mounted in its anchor right now. The
    // element object survives resetLine()/stopTurn() for reuse, so an idle
    // reset line is stale state, not a detachment that needs repairing.
    let lineMounted = false
    let leaveTimer = null
    let tickArmed = false
    let repaintPending = false
    let lastFoldSweep = 0
    let turnStartedAt = 0

    if (typeof document !== 'undefined') {
      // Ids are unique per window, and the CONTENT is rewritten on every
      // register(): a reload re-evaluates the module with a new rule set, and a
      // cached element would keep serving the old text.
      let style = document.getElementById(STYLE_ID)

      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }

      style.textContent = buildCss(prefs())
      styleEl = style
    }

    const scheduleTimeout = (fn, ms) => {
      if (typeof ctx.setTimeout === 'function') {
        return ctx.setTimeout(fn, ms)
      }

      const id = window.setTimeout(fn, ms)

      return () => clearTimeout(id)
    }

    const setActivity = next => {
      if ($activity.get() === next) {
        return
      }

      setActivityAtom(next)
      paintText()
    }

    const setText = (el, text) => {
      if (el.textContent !== text) {
        el.textContent = text
      }
    }

    const paintText = () => {
      if (disposed || !line) {
        return
      }

      const text = $activity.get() || label()
      setText(line.label, text)

      const step = $step.get()
      const stepText = step > 0 ? translate('line.step', step) : ''
      setText(line.step, stepText)

      const since = $stepSince.get()
      const stepSeconds = since ? turnSeconds(since) : 0
      setText(line.stepTimer, since ? translate('line.stepTimer', stepSeconds) : '')

      const aria = [text, stepText].filter(Boolean).join(' · ')

      if (line.el.getAttribute('aria-label') !== aria) {
        line.el.setAttribute('aria-label', aria)
      }

      setText(line.timer, `${turnSeconds(turnStartedAt)}s`)
    }

    /** Cancel a fade-out still in flight (a re-shown line must not be detached). */
    const clearLeaving = () => {
      if (leaveTimer) {
        const cancel = leaveTimer
        leaveTimer = null
        cancel()
      }

      if (line?.el.hasAttribute(LEAVING_ATTR)) {
        line.el.removeAttribute(LEAVING_ATTR)
      }
    }

    /** Take the line out of the DOM now (dispose, or a line already detached). */
    const detachLine = () => {
      clearLeaving()

      if (line?.el.parentNode) {
        line.el.parentNode.removeChild(line.el)
      }

      lineMounted = false
    }

    /**
     * Unmount the line: it fades out in place and detaches when the exit
     * animation is done, so the room it holds does not vanish in one frame. A
     * turn that restarts cancels the fade (ensureLine re-mounts the line);
     * dispose and an already-detached line detach at once.
     */
    const resetLine = immediate => {
      if (!line) {
        return
      }

      if (immediate || disposed || !line.el.parentNode) {
        detachLine()

        return
      }

      lineMounted = false

      if (leaveTimer || line.el.hasAttribute(LEAVING_ATTR)) {
        return
      }

      line.el.setAttribute(LEAVING_ATTR, '')

      leaveTimer = scheduleTimeout(() => {
        leaveTimer = null

        if (line?.el.hasAttribute(LEAVING_ATTR)) {
          detachLine()
        }
      }, LINE_LEAVE_MS)
    }

    /** One document-wide pass per paint: every chat surface and every transcript thread. */
    const transcriptLists = () => {
      const surfaces = []
      const threads = []

      for (const node of document.querySelectorAll('[data-chat-surface], [data-slot="thread"]')) {
        if (typeof node.getAttribute === 'function' && node.getAttribute('data-slot') === 'thread') {
          threads.push(node)
        } else {
          surfaces.push(node)
        }
      }

      return { surfaces, threads }
    }

    const readFocusAtom = name => {
      const atom = host.state && host.state[name]

      return atom && typeof atom.get === 'function' ? atom.get() : null
    }

    let lastFocused = readFocusAtom('focusedSessionId')
    let lastSettledStored = readFocusAtom('focusedStoredSessionId')

    /** Stored id used to pick the focused surface. Core moves
     *  focusedStoredSessionId before focusedSessionId while a resume is in
     *  flight; until the runtime catches up, keep painting the last settled
     *  chat so the status line does not jump onto the newly selected tile. */
    const settledStoredId = () => {
      const runtime = readFocusAtom('focusedSessionId')

      if (runtime === lastFocused) {
        return lastSettledStored
      }

      return readFocusAtom('focusedStoredSessionId') ?? lastSettledStored
    }

    /** The focused chat surface chosen from layout attributes only (no getClientRects). */
    const focusedSurface = surfaces => {
      if (typeof document === 'undefined') {
        return null
      }

      const stored = settledStoredId()
      const tileAnchor = stored ? `session-tile:${stored}` : null
      const list = surfaces || [...document.querySelectorAll('[data-chat-surface]')]

      if (list.length === 0) {
        return null
      }

      return (
        (tileAnchor && list.find(s => s.getAttribute('data-session-anchor') === tileAnchor)) ||
        list.find(s => s.getAttribute('data-session-anchor') === 'workspace') ||
        list.find(s => !s.hasAttribute('data-chat-unfocused')) ||
        null
      )
    }

    /** The visible thread that belongs to the focused chat. */
    const focusedThread = (surfaces, threads) => {
      if (typeof document === 'undefined') {
        return null
      }

      const surface = focusedSurface(surfaces)

      if (surface) {
        const candidate = surface.querySelector(THREAD_SLOT) || null

        if (candidate && candidate.getClientRects().length > 0) {
          return candidate
        }
      }

      let thread = null

      for (const candidate of threads || document.querySelectorAll(THREAD_SLOT)) {
        if (candidate.getClientRects().length === 0) {
          continue
        }

        if (typeof candidate.closest === 'function' && candidate.closest('[data-chat-unfocused]')) {
          continue
        }

        thread = candidate
      }

      return thread
    }

    /** Has this content block anything visible besides the plugin's own line?
     *  Hidden tool / thinking / activity rows have no rects, so a trailing
     *  assistant bubble created just for a tool call counts as empty. */
    const contentHasVisible = (content, ownLine = null) => {
      if (!content) {
        return false
      }

      for (const child of content.children) {
        if (ownLine && child === ownLine.el) {
          continue
        }

        if (child.getClientRects().length > 0) {
          return true
        }
      }

      return false
    }

    /** Prefer the newest bubble that actually shows something (text / card);
     *  anchoring into an empty trailing tool-only bubble leaves the line a
     *  whole footer + message gap below the last thing the user can see. */
    const pickAnchor = (pair, ownLine = null) => {
      const contents = pair.querySelectorAll('[data-slot="aui_assistant-message-content"]')

      for (let i = contents.length - 1; i >= 0; i--) {
        if (contentHasVisible(contents[i], ownLine)) {
          return contents[i]
        }
      }

      return contents[contents.length - 1] || pair
    }

    /** Marks that make a pair busy on their own; an activity row counts too,
     *  unless it is core's sr-only mirror. One query covers all of them. */
    const BUSY_MARK_SELECTOR =
      '[data-message-streaming="true"], [data-slot="aui_response-loading"], [data-slot="tool-progress"]'

    /** Does this pair show live work from its own DOM? Streaming is only one
     *  sign: between model outputs a tool runs or an approval waits with no
     *  streaming attribute, and the running turn is still the one to anchor. */
    const pairIsBusy = pair => {
      const mark = pair.querySelector(`${BUSY_MARK_SELECTOR}, [data-slot="aui_turn-activity"]`)

      if (!mark) {
        return false
      }

      if (!String(mark.className || '').includes('sr-only')) {
        return true
      }

      // The first match was core's screen-reader mirror: another mark decides.
      return Boolean(pair.querySelector(BUSY_MARK_SELECTOR))
    }

    /**
     * The pair a live turn's work is in: the newest pair that holds assistant
     * markup. A prompt sent while a turn is still running mounts a fresh pair
     * carrying only its user bubble — the running turn is one pair back, and
     * resolving to the empty pair would move the status line off it. With no
     * assistant bubble mounted yet (a fresh turn) the newest pair is the turn.
     * The scan stops at the newest pair that holds assistant markup: an answer
     * older than the one on screen cannot belong to a running turn, so a stale
     * marker on it never pulls the line off the new prompt.
     */
    const LIVE_PAIR_SLOT = '[data-slot="aui_turn-pair"]'
    const LIVE_PAIR_CONTENT = '[data-slot="aui_assistant-message-content"]'

    /**
     * The live turn's pair: the newest pair that already holds assistant
     * content, else the newest busy pair looking back a group, else the newest
     * pair. Walks the content root's message groups from the END (one or two
     * siblings in practice) instead of querying every turn pair in a long
     * transcript on each repaint. Core renders one turn pair per message group
     * (TurnRow's data-slot="aui_turn-pair"), which this walk relies on.
     */
    const livePairIn = thread => {
      const content = thread.querySelector('[data-slot="aui_thread-content"]')
      let group = content ? content.lastElementChild : null
      let last = null

      while (group) {
        if (group.getAttribute('data-slot') === 'aui_message-group') {
          last = group.querySelector(LIVE_PAIR_SLOT)

          if (last) {
            break
          }
        }

        group = group.previousElementSibling
      }

      if (!last) {
        return null
      }

      if (last.querySelector(LIVE_PAIR_CONTENT)) {
        return last
      }

      let prev = last.closest('[data-slot="aui_message-group"]')
      prev = prev ? prev.previousElementSibling : null

      while (prev) {
        if (prev.getAttribute('data-slot') === 'aui_message-group') {
          const pair = prev.querySelector(LIVE_PAIR_SLOT)

          if (pair) {
            if (pairIsBusy(pair)) {
              return pair
            }

            if (pair.querySelector(LIVE_PAIR_CONTENT)) {
              break
            }
          }
        }

        prev = prev.previousElementSibling
      }

      return last
    }

    /** The focused thread's live turn pair + line anchor. */
    const resolveLive = target => {
      // A null thread is the result of this paint's visibility check. Looking
      // for it a second time during a switch only repeats the document scan.
      if (!target) {
        return null
      }

      const pair = livePairIn(target)

      if (!pair) {
        return null
      }

      return { thread: target, pair, anchor: pickAnchor(pair, line) }
    }

    const ensureLine = anchor => {
      if (typeof document === 'undefined') {
        return
      }

      if (!line) {
        line = makeLine()
      }

      clearLeaving()

      if (line.el.parentNode !== anchor) {
        anchor.appendChild(line.el)
      }

      lineMounted = true
    }

    /** Whether the node is still in the document's own tree. */
    const isAttached = node => {
      if (!node) {
        return false
      }

      if (typeof node.isConnected === 'boolean') {
        return node.isConnected
      }

      let current = node

      while (current) {
        if (typeof document !== 'undefined' && current === document.body) {
          return true
        }

        current = current.parentNode
      }

      return false
    }

    const CHAT_MUTATION_SELECTOR =
      '[data-chat-surface], [data-slot="thread"], [data-slot="aui_turn-pair"], [data-slot="aui_assistant-message-content"]'

    /**
     * Does this batch touch a chat surface / transcript at all? Unrelated DOM
     * churn (menus, sidebar, settings panels) must never reach the transcript
     * scans in paint(). Added subtrees are queried once; removed roots are
     * matched only at the root — their detached descendants are never walked.
     */
    const isChatMutationBatch = records =>
      records.some(record => {
        const rawTarget = record?.target
        const target = rawTarget && rawTarget.nodeType === 1 ? rawTarget : rawTarget?.parentElement

        if (target && typeof target.closest === 'function' && target.closest(CHAT_MUTATION_SELECTOR)) {
          return true
        }

        for (const node of record?.addedNodes || []) {
          if (!node || node.nodeType !== 1) {
            continue
          }

          if (typeof node.matches === 'function' && node.matches(CHAT_MUTATION_SELECTOR)) {
            return true
          }

          if (
            node.childElementCount !== 0 &&
            typeof node.querySelector === 'function' &&
            node.querySelector(CHAT_MUTATION_SELECTOR)
          ) {
            return true
          }
        }

        for (const node of record?.removedNodes || []) {
          if (
            node &&
            node.nodeType === 1 &&
            typeof node.matches === 'function' &&
            node.matches(CHAT_MUTATION_SELECTOR)
          ) {
            return true
          }
        }

        return false
      })

    const ANCHOR_SELECTOR =
      '[data-slot="aui_assistant-message-content"], [data-slot="aui_turn-pair"]'

    /** Did this mutation batch mount a new turn pair / assistant content block? */
    const addsAnchor = records =>
      records.some(record => {
        const added = record?.addedNodes

        if (!added || typeof added.length !== 'number') {
          return false
        }

        for (const node of added) {
          if (!node || node.nodeType !== 1) {
            continue
          }

          if (typeof node.matches === 'function' && node.matches(ANCHOR_SELECTOR)) {
            return true
          }

          const slot = typeof node.getAttribute === 'function' ? node.getAttribute('data-slot') : null

          if (slot === 'aui_assistant-message-content' || slot === 'aui_turn-pair') {
            return true
          }

          if (
            typeof node.querySelector === 'function' &&
            node.childElementCount !== 0 &&
            node.querySelector(ANCHOR_SELECTOR)
          ) {
            return true
          }
        }

        return false
      })

    /** Did this batch add or remove an ELEMENT? Streaming token deltas only swap text
     *  nodes (nodeType 3), which never move the anchor: repainting for those ran a whole
     *  layout pass 5×/s exactly while the stream was rendering. A structural mutation
     *  (a new paragraph, tool row, content block) still schedules the debounced repaint. */
    const structuresChanged = records =>
      records.some(record => {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            return true
          }
        }

        for (const node of record.removedNodes) {
          if (node.nodeType === 1) {
            return true
          }
        }

        return false
      })

    const paneStates = new Map()

    const anyPaneLive = () => $turn.get() || paneStates.size > 0

    const paintPaneText = state => {
      const text = label()
      const stepText = state.step > 0 ? translate('line.step', state.step) : ''
      setText(state.line.label, text)
      setText(state.line.step, stepText)
      setText(state.line.stepTimer, '')
      const aria = [text, stepText].filter(Boolean).join(' · ')

      if (state.line.el.getAttribute('aria-label') !== aria) {
        state.line.el.setAttribute('aria-label', aria)
      }

      setText(state.line.timer, `${turnSeconds(state.startedAt)}s`)
    }

    const paintOtherTimers = () => {
      for (const state of paneStates.values()) {
        if (state.line && state.startedAt) {
          setText(state.line.timer, `${turnSeconds(state.startedAt)}s`)
        }
      }
    }

    const armTick = () => {
      if (tickArmed || disposed || !anyPaneLive()) {
        return
      }

      tickArmed = true
      scheduleTimeout(() => {
        tickArmed = false

        if (disposed || !anyPaneLive()) {
          return
        }

        // A hidden window still needs the chain armed (the timers read right
        // again on return), but writing text paints nothing visible and costs
        // layout on every second in the background.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          armTick()

          return
        }

        if ($turn.get()) {
          paintText()
        }

        paintOtherTimers()
        armTick()
      }, 1000)
    }

    /** Step count for a non-focused running pane. The line stays neutral: no
     *  tool name, command or preview text is read out of the pane's DOM. */
    const paneStep = pair => pair.querySelectorAll('[data-tool-row]').length

    const dropPaneState = (thread, state) => {
      if (state.line?.el.parentNode) {
        state.line.el.parentNode.removeChild(state.line.el)
      }

      paneStates.delete(thread)
    }

    /**
     * Every OTHER visible chat pane that is running gets its own line.
     * Focused chat keeps the event-driven line; these panes read the step
     * count from their own DOM because gateway events carry runtime session
     * ids the DOM does not.
     */
    const paintOtherPanes = (skipThread, lists) => {
      if (typeof document === 'undefined') {
        return
      }

      const settle = prefs().settleMs
      // Focused chat keeps the event-driven line; identify its surface from
      // attributes only so an idle repaint never pays getClientRects/livePairIn
      // on the focused transcript.
      let focusedOwner = null

      if (!skipThread) {
        const surface = focusedSurface(lists?.surfaces)
        focusedOwner = surface && typeof surface.contains === 'function' ? surface : null
      }

      for (const thread of lists?.threads || document.querySelectorAll(THREAD_SLOT)) {
        if (thread === skipThread) {
          continue
        }

        if (focusedOwner && focusedOwner.contains(thread)) {
          // A pane that was non-focused a moment ago may still hold a fallback line: the
          // focused thread keeps the event-driven line only, so drop that state here —
          // otherwise it (and the 1s tick, anyPaneLive) outlives the focus switch while
          // the chat is idle.
          const stale = paneStates.get(thread)

          if (stale) {
            dropPaneState(thread, stale)
          }

          continue
        }

        if (!isAttached(thread)) {
          const stale = paneStates.get(thread)

          if (stale) {
            dropPaneState(thread, stale)
          }

          continue
        }

        const pair = thread.getClientRects().length > 0 ? livePairIn(thread) : null
        const running = Boolean(pair) && pairIsBusy(pair)
        let state = paneStates.get(thread)

        if (!running) {
          if (!state) {
            continue
          }

          const remaining = settle - (Date.now() - state.lastSeenAt)

          if (remaining > 0) {
            if (!state.sweepArmed) {
              state.sweepArmed = true
              scheduleTimeout(() => {
                state.sweepArmed = false

                if (!disposed) {
                  paint()
                }
              }, remaining + 30)
            }

            continue
          }

          dropPaneState(thread, state)
          continue
        }

        if (!state) {
          state = {
            pair: null,
            line: null,
            step: 0,
            startedAt: Date.now(),
            lastSeenAt: Date.now(),
            sweepArmed: false
          }
          paneStates.set(thread, state)
        }

        state.sweepArmed = false
        state.lastSeenAt = Date.now()

        if (state.pair && state.pair !== pair) {
          state.startedAt = Date.now()
        }

        state.pair = pair

        const anchor = pickAnchor(pair, state.line)

        if (!state.line) {
          state.line = makeLine()
        }

        if (state.line.el.parentNode !== anchor) {
          anchor.appendChild(state.line.el)
        }

        state.step = paneStep(pair)
        paintPaneText(state)
      }

      for (const [thread, state] of [...paneStates]) {
        if (!isAttached(thread)) {
          dropPaneState(thread, state)
        }
      }
    }

    /**
     * The settled "Worked for Xs" line is a read-only time readout, so its
     * fold must never be open: a fold left open (a stored open state, or one
     * opened before the stylesheet loaded) would show its process rows with no
     * handle to close them. Click its toggle shut once; the data mark stops a
     * second click before React has updated the toggle's aria-expanded.
     */
    const collapseOpenWorkFolds = () => {
      if (typeof document === 'undefined') {
        return
      }

      // A mark left behind once React reports the fold closed (aria-expanded
      // flipped to false) is stale: clear it so a later open fold is never
      // skipped as already-collapsed.
      for (const stale of document.querySelectorAll(
        '[data-bp-fold-closed]:not([aria-expanded="true"])'
      )) {
        stale.removeAttribute('data-bp-fold-closed')
      }

      for (const toggle of document.querySelectorAll(
        '[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"][aria-expanded="true"]'
      )) {
        if (toggle.hasAttribute('data-bp-fold-closed')) {
          continue
        }

        toggle.setAttribute('data-bp-fold-closed', '')
        toggle.click()
      }
    }

    /** Drop every transient fold mark (module teardown / fresh registration). */
    const clearFoldClosedMarks = () => {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
        return
      }

      for (const el of document.querySelectorAll('[data-bp-fold-closed]')) {
        el.removeAttribute('data-bp-fold-closed')
      }
    }

    /**
     * A real click or keyboard activation on the settled fold's toggle must not
     * bring the process back. Capture on the document so React's delegated
     * handler never sees it; a programmatic `.click()` is untrusted and still
     * passes through — that is how collapseOpenWorkFolds closes a stored fold.
     */
    const blockWorkFoldToggle = event => {
      if (!event.isTrusted) {
        return
      }

      const target = event.target

      if (
        target &&
        typeof target.closest === 'function' &&
        target.closest('[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"]')
      ) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const paint = () => {
      if (disposed) {
        return
      }

      // A stored-open fold only needs closing after a turn settles or a transcript
      // renders: while a turn is live the current turn has no settled work
      // summary yet, so the document-wide sweep waits — and the throttle
      // restarts, so the first idle paint after the turn sweeps the fold even
      // on a short turn.
      const at = Date.now()
      const turnLive = $turn.get()

      if (turnLive) {
        lastFoldSweep = 0
      } else if (at - lastFoldSweep >= 1000) {
        lastFoldSweep = at
        collapseOpenWorkFolds()
      }

      // Even when the focused chat is idle, another visible pane may be
      // running: keep scanning here so its grip line is discovered/mounted.
      const lists = typeof document === 'undefined' ? null : transcriptLists()
      const focusThread = turnLive ? focusedThread(lists?.surfaces, lists?.threads) : null

      if (turnLive) {
        if (focusThread) {
          const focusState = paneStates.get(focusThread)

          if (focusState) {
            dropPaneState(focusThread, focusState)
          }
        }

        const target = resolveLive(focusThread)

        if (target) {
          ensureLine(target.anchor)
          paintText()
        } else if (line) {
          resetLine()
        }
      } else if (line) {
        resetLine()
      }

      // Only OTHER visible panes are scanned: the focused chat keeps the event-driven
      // line, so while no turn is live its transcript pays no getClientRects/livePairIn
      // queries here and any leftover pane state on it is dropped.
      paintOtherPanes(turnLive ? focusThread : null, lists)

      if (anyPaneLive()) {
        armTick()
      }
    }

    const scheduleRepaint = () => {
      if (repaintPending || disposed) {
        return
      }

      repaintPending = true
      scheduleTimeout(() => {
        repaintPending = false

        if (!disposed) {
          paint()
        }
      }, REPAINT_MS)
    }

    const isOwnLineTarget = target => {
      if (line && line.el.contains(target)) {
        return true
      }

      for (const state of paneStates.values()) {
        if (state.line && state.line.el.contains(target)) {
          return true
        }
      }

      return false
    }

    const anyLineDetached = () => {
      // A line explicitly unmounted by resetLine()/stopTurn() is a stale
      // reusable object, not a lost line: only a line that is expected to be
      // mounted but left the document needs the same-microtask repair.
      if (line && lineMounted && !isAttached(line.el)) {
        return true
      }

      for (const state of paneStates.values()) {
        if (state.line && !isAttached(state.line.el)) {
          return true
        }
      }

      return false
    }

    // The transcript mutating is the only thing that can move the anchor or
    // re-add the live pair, so it drives the repaint instead of polling. A
    // detached line or a new anchor block is repaired on THIS microtask — the
    // same frame, before paint — so React re-rendering the bubble never leaves
    // a visible gap. It runs even when the focused chat is idle: another pane
    // may be running.
    const onMutations = records => {
      if (disposed) {
        return
      }

      // appendChild reports the host bubble as the target. Mounting our
      // own line there should not schedule another scan 200ms later.
      if (records.every(record => isOwnLineTarget(record.target) ||
          (!record.removedNodes.length && record.addedNodes.length === 1 && isOwnLineTarget(record.addedNodes[0])))) {
        return
      }

      // A removed ancestor (a route unmounting mid-turn) takes the line's
      // parent with it: the record target sits outside any chat selector,
      // so the chat-mutation filter below would drop the batch and skip
      // the promised same-microtask repair. The detached check is pure
      // isConnected/parentNode reads — no selector queries — so it runs
      // first and unrelated panels still pay nothing.
      if (anyLineDetached()) {
        paint()

        return
      }

      // Streaming often replaces only text nodes. Check the node types before
      // walking ancestors to find a chat surface on every token.
      if (!structuresChanged(records) || !isChatMutationBatch(records)) {
        return
      }

      const activeWatch =
        $turn.get() || paneStates.size > 0 || Boolean(line && line.el && line.el.parentNode)

      if (activeWatch && addsAnchor(records)) {
        paint()

        return
      }

      scheduleRepaint()
    }

    const observer =
      typeof document === 'undefined'
        ? null
        : typeof ctx.observeMutations === 'function'
          ? { disconnect: ctx.observeMutations(onMutations, { childList: true, subtree: true, elementsOnly: true }) }
          : typeof MutationObserver !== 'undefined'
            ? new MutationObserver(onMutations)
            : null

    if (observer && typeof observer.observe === 'function') {
      observer.observe(document.body, { childList: true, subtree: true })
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('click', blockWorkFoldToggle, true)
    }

    unsubscribePrefs = $prefs.subscribe(() => {
      if (styleEl) {
        styleEl.textContent = buildCss(prefs())
      }

      paint()
    })

    /** In-flight tool counts per session (not focus-scoped: the count follows the call). */
    const pendingBySession = Object.create(null)

    /** Sessions paused on a user-facing request (approval / clarify / code). The
     *  turn is still open while the card waits, so the line must stay too. */
    const waitingBySession = new Set()

    /** Session a stream event belongs to. An unscoped event (no session_id)
     *  follows core's pin: the session that received this stream's `message.start`
     *  (else the focused chat). Pinning keeps a start and its late completion on
     *  ONE key even when the user switches chats mid-turn — keying by "whoever
     *  is focused now" would leave the old chat's count stuck at 1. */
    let unscopedOwner = null

    const pinUnscoped = event => {
      if (!event?.session_id && !unscopedOwner) {
        const focused = host.state.focusedSessionId.get()
        if (focused) {
          unscopedOwner = String(focused)
        }
      }
    }

    const sessionKey = event => {
      if (event?.session_id) {
        return String(event.session_id)
      }

      pinUnscoped(event)

      return String(unscopedOwner || host.state.focusedSessionId.get() || '')
    }

    // Session bookkeeping follows the stream, even in the background. Only
    // the focused chat may update the visible line or start its timers.
    const isMine = event => {
      const owner = event?.session_id || unscopedOwner
      return !owner || owner === host.state.focusedSessionId.get()
    }

    const bumpPending = (event, delta) => {
      const key = sessionKey(event)
      if (!key) {
        return
      }

      const next = (pendingBySession[key] || 0) + delta
      if (next > 0) {
        pendingBySession[key] = next
      } else {
        delete pendingBySession[key]
      }
    }

    const clearWaiting = event => {
      const session = sessionKey(event)
      if (session) {
        waitingBySession.delete(session)
      }
    }

    const resetPending = session => {
      if (session) {
        delete pendingBySession[session]
        waitingBySession.delete(session)
        return
      }

      for (const key of Object.keys(pendingBySession)) {
        delete pendingBySession[key]
      }
      waitingBySession.clear()
    }

    let lastLiveAt = 0
    let closeArmed = false

    const focusedLive = () => {
      if (host.state.busy.get() || host.state.awaitingResponse.get()) {
        return true
      }

      const focused = host.state.focusedSessionId.get()

      return Boolean(
        focused &&
          ((host.state.busyBySession.get() || {})[focused] ||
            pendingBySession[focused] > 0 ||
            waitingBySession.has(focused))
      )
    }

    const focusedBusy = () => {
      const focused = host.state.focusedSessionId.get()

      return Boolean(host.state.busy.get() || (focused && (host.state.busyBySession.get() || {})[focused]))
    }

    const stopTurn = () => {
      if ($turn.get()) {
        $turn.set(false)
      }

      resetLine()
      turnStartedAt = 0
      $activity.set('')
      $step.set(0)
      $stepSince.set(0)
    }

    const armClose = (ms = prefs().settleMs) => {
      if (closeArmed) {
        return
      }

      closeArmed = true
      scheduleTimeout(close, Math.max(0, ms))
    }

    const close = () => {
      closeArmed = false

      if (!$turn.get()) {
        return
      }

      if (focusedLive()) {
        lastLiveAt = Date.now()
        armClose()

        return
      }

      const remaining = prefs().settleMs - (Date.now() - lastLiveAt)

      if (remaining > 0) {
        armClose(remaining)

        return
      }

      stopTurn()
      // Only THIS chat's bookkeeping ends with its turn: other panes' counts
      // and wait flags must survive a focused turn's close. No focused chat
      // means no bookkeeping of ours to end (resetPending() would wipe ALL).
      const focused = host.state.focusedSessionId.get()
      if (focused) resetPending(focused)
    }

    /** Open (or keep open) the turn; `close()` ends it. */
    const live = () => {
      lastLiveAt = Date.now()

      if (!$turn.get()) {
        turnStartedAt = Date.now()
        $activity.set('')
        $step.set(0)
        $stepSince.set(0)
        $turn.set(true)
        paint()
      }

      armClose()
    }

    let wasFocusedBusy = focusedBusy()

    const syncBusy = () => {
      const focused = host.state.focusedSessionId.get()

      if (focused !== lastFocused) {
        lastFocused = focused
        lastSettledStored = readFocusAtom('focusedStoredSessionId')
        setActivity('')

        // The line lives in ONE chat's transcript: a focus switch must not carry
        // the previous chat's line into another. The global `busy` can lag the
        // switch and still be true for the previously focused chat, so only the
        // NEW chat's own per-session signals may reopen the turn on this tick;
        // a later atom or event starts it normally.
        if ($turn.get()) {
          stopTurn()
        }

        const bySession = focused ? (host.state.busyBySession.get() || {})[focused] : false
        wasFocusedBusy = Boolean(bySession)

        if (focused && (bySession || pendingBySession[focused] > 0 || waitingBySession.has(focused))) {
          live()
        }

        return
      }

      const busyNow = focusedBusy()

      if (busyNow && !wasFocusedBusy) {
        if (focused) resetPending(focused)
        setActivity('')
        turnStartedAt = Date.now()
        $step.set(0)
        $stepSince.set(0)
      }

      wasFocusedBusy = busyNow

      if (focusedLive()) {
        live()
      }
    }

    const onLive = (type, handler) =>
      ctx.onEvent(type, event => {
        if (event.replayed) {
          return
        }

        // Any real turn activity means the user is no longer the one being
        // waited on.
        clearWaiting(event)
        if (!isMine(event)) {
          return
        }

        live()
        handler?.(event)
      })

    /** Requests for approval, clarification or credentials pause the turn.
     *  Keep its status visible until the next activity clears the wait. */
    const onWaiting = (type, key) =>
      ctx.onEvent(type, event => {
        if (event.replayed) {
          return
        }

        const session = sessionKey(event)
        if (session) {
          waitingBySession.add(session)
        }

        if (isMine(event)) {
          live()
          setActivity(translate(key))
        }
      })

    ctx.onEvent('tool.start', event => {
      if (event.replayed) {
        return
      }

      bumpPending(event, 1)
      clearWaiting(event)

      if (isMine(event)) {
        live()
        $step.set($step.get() + 1)
        $stepSince.set(Date.now())
        setActivity('')
        paintText()
      }
    })

    // Refreshes the latch only: naming the tool being prepared is process detail.
    onLive('tool.generating')

    ctx.onEvent('tool.complete', event => {
      if (event.replayed) {
        return
      }

      bumpPending(event, -1)
      clearWaiting(event)

      if (isMine(event)) {
        live()
        $stepSince.set(0)
        setActivity('')
        paintText()
      }
    })

    // Refreshes the latch only: progress percent / message text stays off the line.
    onLive('tool.progress')
    onLive('message.start', event => {
      pinUnscoped(event)
    })
    onLive('message.interim')
    onLive('message.delta', () => setActivity(translate('activity.writing')))
    onLive('thinking.delta', () => setActivity(''))
    onLive('reasoning.delta')

    onWaiting('approval.request', 'activity.waitingApproval')
    onWaiting('clarify.request', 'activity.waitingReply')
    onWaiting('connection.request', 'activity.waitingConnection')
    onWaiting('secret.request', 'activity.waitingCredential')
    onWaiting('sudo.request', 'activity.waitingPermission')
    onWaiting('vault.code.request', 'activity.waitingCode')
    onWaiting('vault.save_login.request', 'activity.waitingSignIn')
    onWaiting('vault.unlock.request', 'activity.waitingUnlock')

    onLive('status.update', event => {
      if (event.payload?.kind === 'compacting') {
        setActivity(translate('activity.summarizing'))
      }
    })

    /** The wait ended without a real activity event (cancel / timeout / another
     *  viewer answered): drop the wait flag for THAT chat only — never sweep
     *  every session — so the latch can settle instead of holding the line
     *  open until the next turn. */
    ctx.onEvent('request.cancel', event => {
      if (event.replayed) {
        return
      }

      clearWaiting(event)
      if (!isMine(event)) {
        return
      }

      setActivity('')

      if ($turn.get()) {
        live()
      }
    })

    for (const type of [
      'approval.settled',
      'clarify.settled',
      'vault.code.expire',
      'vault.save_login.expire',
      'vault.unlock.expire'
    ]) {
      ctx.onEvent(type, event => {
        if (event.replayed) {
          return
        }

        clearWaiting(event)
        if (!isMine(event)) {
          return
        }

        setActivity('')

        if ($turn.get()) {
          live()
        }
      })
    }

    ctx.onEvent('message.complete', event => {
      if (event.replayed) {
        return
      }

      // Core seals every open tool part at message.complete (a `tool.complete`
      // lost to a degraded socket would otherwise pin the latch forever), so
      // reconcile this chat's in-flight count and wait flag here too.
      const session = sessionKey(event)

      if (session) {
        resetPending(session)
      }

      if (isMine(event)) {
        setActivity('')
      }

      // Another chat finishing must not release the current stream's pin.
      if (session === unscopedOwner) {
        unscopedOwner = null
      }
    })

    const unsubscribe = [
      host.state.busy,
      host.state.busyBySession,
      host.state.focusedSessionId,
      host.state.focusedStoredSessionId,
      host.state.awaitingResponse
    ]
      .filter(state => state && typeof state.subscribe === 'function')
      .map(state => state.subscribe(syncBusy))

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        disposed = true

        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        for (const off of unsubscribe) {
          off()
        }

        if (unsubscribePrefs) {
          unsubscribePrefs()
        }

        observer?.disconnect()
        if (typeof document !== 'undefined') {
          document.removeEventListener('click', blockWorkFoldToggle, true)
        }
        clearFoldClosedMarks()
        resetLine()
        for (const [thread, state] of [...paneStates]) {
          dropPaneState(thread, state)
        }
        if (styleEl) {
          styleEl.remove()
        }

        closeArmed = false
        resetPending()
        $turn.set(false)
      })
    }

    // The plugin can be enabled mid-turn, and a session can already be busy.
    clearFoldClosedMarks()
    collapseOpenWorkFolds()
    if (focusedLive()) {
      live()
    }
  }
}
