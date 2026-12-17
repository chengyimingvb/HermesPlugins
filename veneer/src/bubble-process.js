/**
 * Bubble process — collapse the running turn's process under the assistant
 * bubble into ONE live line.
 *
 * While the agent works, the transcript shows every thought and tool call as
 * its own row under the bubble. This plugin hides the live turn's rows and
 * mounts a single status row inside the live bubble: a steady square, the
 * latest activity label (from gateway events) and a per-turn timer. Once the
 * turn settles the core folds the work into its own "Worked for Xs" line, the
 * plugin's line goes away, and settled history keeps its normal unfold.
 *
 * Placement: a plugin-owned DOM node appended inside the live turn's last
 * `[data-slot="aui_assistant-message-content"]` (falling back to the turn pair
 * before any assistant message mounts). The live turn pair is tagged
 * `data-bp-live`; the injected stylesheet hides tool rows and core's own
 * under-bubble activity rows only INSIDE that tag, so history and other chats
 * are untouched.
 *
 * Why DOM and not a slot: the SDK exposes no seam under the bubble
 * (`transcript.directives` needs the model to emit `::name{…}`), and core's
 * own status row is suppressed exactly while a tool call runs. A plugin-owned
 * node plus a MutationObserver that re-attaches it is the only way without
 * core edits.
 *
 * Data: host.state atoms + gateway events, same latch (the
 * gateway's `busy` drops between two tool calls; the turn is held by its own
 * live signals and closed after `settleMs` of silence). Only the FOCUSED chat
 * narrates.
 *
 * Cost: one deadline timer per close window while a turn is open, one 1s tick
 * while the line is mounted, and a debounced repaint on transcript mutations.
 * Plain ESM, loaded uncompiled; only @hermes/plugin-sdk, react and
 * react/jsx-runtime resolve.
 */

import { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, host, useValue, Button, Input } from '@hermes/plugin-sdk'

const ID = 'bubble-process'

const isChinese = () => {
  const fromDom = typeof document === 'undefined' ? '' : document.documentElement.lang || ''
  const fromNavigator = typeof navigator === 'undefined' ? '' : navigator.language || ''
  return (fromDom || fromNavigator).toLowerCase().startsWith('zh')
}

const zh = (zhText, enText) => (isChinese() ? zhText : enText)

// Resolved per render/write, not at module scope: the app can switch locale
// live, and a module-level DOM read breaks any non-browser loader (the harness).
const label = () => zh('思考中', 'Thinking')

/**
 * What the turn is doing RIGHT NOW, derived from gateway events. '' means "no
 * specific activity" and the line falls back to 思考中.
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

/** Progress detail of the running tool (`42%` / a progress message). */
const $progress = atom('')

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Edited in Settings ▸ Plugins ▸ Bubble process, persisted per profile. Read
// through a coercing reader: a hand-edited record must not poison the CSS.

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = {
  toolRows: true,
  coreRow: true,
  settleMs: 3000,
  lineHeightPx: 24,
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

/** Attribute on the live turn pair; scopes every hide rule to the running turn. */
const LIVE_ATTR = 'bp-live'

/** Attribute on the plugin-owned line node (CSS hook / diagnostics / tests). */
const LINE_ATTR = 'bubble-process-line'

/** Element id of the injected stylesheet. */
const STYLE_ID = 'bubble-process-css'

/**
 * The line's own look, aligned with core's scaffold rows and, under the Portal
 * (new) shell, with the redesigned live wait row: full ink at the quiet
 * opacity, 1rem glyph cell, arc spinner, brand-coloured tabular clock and the
 * paragraph rhythm under prose. Classic keeps the dither square.
 */
const lineCss = p => {
  const lineHeightPx = Number.isFinite(p?.lineHeightPx) ? p.lineHeightPx : 24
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
  `[data-${LINE_ATTR}] [data-bp-steptimer],\n` +
  `[data-${LINE_ATTR}] [data-bp-progress] {\n` +
  '  flex: 0 0 auto;\n' +
  '  font-size: calc(0.625rem * var(--conversation-meta-scale, 1));\n' +
  '  font-variant-numeric: tabular-nums;\n' +
  '  color: var(--conversation-scaffold-meta, var(--ui-text-tertiary));\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-progress] {\n` +
  '  color: var(--conversation-scaffold-text, var(--ui-text-secondary));\n' +
  '}\n' +
  `[data-${LINE_ATTR}] [data-bp-meta]:empty,\n` +
  `[data-${LINE_ATTR}] [data-bp-steptimer]:empty,\n` +
  `[data-${LINE_ATTR}] [data-bp-progress]:empty {\n` +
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
  `:root[data-shell="portal"] [data-${LINE_ATTR}] :is([data-bp-meta], [data-bp-steptimer], [data-bp-progress]) {\n` +
  '  font-family: var(--portal-font-signal, inherit);\n' +
  '  font-size: var(--portal-type-meta-size, 0.75rem);\n' +
  '}\n' +
  '@media (prefers-reduced-motion: reduce) {\n' +
  `  :root[data-shell="portal"] [data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '    animation: none;\n' +
  '  }\n' +
  '}\n' +
  `:root[data-renderer-animations-paused] [data-${LINE_ATTR}] [data-bp-glyph="spin"] {\n` +
  '  animation: none !important;\n' +
  '}\n'
  )
}

const buildCss = p => {
  let css = ''

  // Live turn only: settled turns fold on their own and history can still be
  // unfolded row by row, so neither is touched. Approval cards and the
  // changed-files card are other slots and stay.
  if (p.toolRows) {
    css += `[data-${LIVE_ATTR}] [data-slot="tool-block"] { display: none !important; }\n`
    // Thinking headers/body are the same kind of process row under the bubble
    // (core's "思考了 1 秒" line). The plugin's line already narrates 思考中.
    css +=
      `[data-${LIVE_ATTR}] [data-slot="aui_thinking-disclosure"],\n` +
      `[data-${LIVE_ATTR}] [data-slot="aui_thinking-snippet"] { display: none !important; }\n`
  }

  // Core's under-bubble status row and the pre-first-token loading row are the
  // second narrator of the same wait; the plugin's line replaces them. Scoped
  // to the live turn pair so no other chat loses its rows.
  if (p.coreRow) {
    css +=
      `[data-${LIVE_ATTR}] [data-slot="aui_turn-activity"],\n` +
      `[data-${LIVE_ATTR}] [data-slot="aui_response-loading"] { display: none !important; }\n`
  }

  // A settled turn folds into one "Worked for 12s" line. Keep its time readout
  // visible, but drop the handle: the line is read-only so the process never
  // unfolds (blockWorkFoldToggle also swallows a keyboard activation).
  css +=
    `[data-slot="aui_turn-work-summary"] { pointer-events: none; cursor: default; }\n` +
    `[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"] > span:last-child { display: none !important; }\n`

  return css + lineCss(p)
}

/** The SDK re-exports nanostores' own `atom`, whose `set` skips an identical value. */
const setActivityAtom = next => $activity.set(next)

/** Last path segment of the tool's target, for "Editing plugin.js". */
const baseName = path => {
  if (typeof path !== 'string' || !path) {
    return ''
  }

  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || ''
}

/** One-line clip for concrete detail (command, query, pattern, preview). */
const clip = (text, max = 44) => {
  if (typeof text !== 'string') {
    return ''
  }

  const flat = text.replace(/\s+/g, ' ').trim()

  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Verb + target per tool family. Unknown tools keep their raw name. */
const describeTool = payload => {
  const name = String(payload?.name || '')
  const args = payload?.args || {}
  const file = baseName(args.path || args.file_path || args.filename || payload?.preview || '')
  const detail = text => {
    const part = clip(text)

    return part ? ` · ${part}` : ''
  }

  switch (name) {
    case 'patch':
    case 'edit_file':
    case 'write_file':
    case 'multi_edit':
      return file ? zh(`编辑 ${file}`, `Editing ${file}`) : zh('编辑文件', 'Editing files')
    case 'read_file':
    case 'read_multiple_files':
      return file ? zh(`读取 ${file}`, `Reading ${file}`) : zh('读取文件', 'Reading files')
    case 'terminal':
      return zh(`执行命令${detail(args.command || payload?.preview)}`, `Running a command${detail(args.command || payload?.preview)}`)
    case 'search_files':
    case 'grep':
    case 'glob':
      return zh(`搜索代码${detail(args.pattern || args.query)}`, `Searching the code${detail(args.pattern || args.query)}`)
    case 'web_search':
      return zh(`查阅资料${detail(args.query)}`, `Looking things up${detail(args.query)}`)
    case 'web_extract':
      return zh(`读取网页${detail(args.url || args.urls)}`, `Reading a page${detail(args.url || args.urls)}`)
    case 'todo':
    case 'todo_list':
      return zh('整理待办', 'Updating the todo list')
    case 'delegate_task':
      return zh(`分派子任务${detail(args.description || args.goal)}`, `Delegating work${detail(args.description || args.goal)}`)
    case 'browser_exec':
      return zh(`操作浏览器${detail(payload?.preview)}`, `Driving the browser${detail(payload?.preview)}`)
    default:
      return name ? zh(`调用 ${name}${detail(payload?.preview)}`, `Running ${name}${detail(payload?.preview)}`) : ''
  }
}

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

  const progressEl = document.createElement('span')
  progressEl.setAttribute('data-bp-progress', '')

  const timerEl = document.createElement('span')
  timerEl.setAttribute('data-bp-timer', '')
  timerEl.setAttribute('aria-hidden', 'true')

  el.append(glyphCell, labelEl, stepEl, stepTimerEl, progressEl, timerEl)

  return { el, label: labelEl, step: stepEl, stepTimer: stepTimerEl, progress: progressEl, timer: timerEl }
}

function turnSeconds(since) {
  if (!since) {
    return 0
  }

  return Math.max(0, Math.floor((Date.now() - since) / 1000))
}

// ── Settings ▸ Plugins ▸ Bubble process ──────────────────────────────────
// A LOCAL draft, written on Save: per-keystroke writes would push half-typed
// numbers into live rules.
const HINT_STYLE = { fontSize: 11, color: 'var(--ui-text-tertiary)', lineHeight: 1.5 }
const FIELD_LABEL_STYLE = { fontSize: 12, fontWeight: 500 }
const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: 4 }
const CHECK_ROW_STYLE = { display: 'flex', alignItems: 'center', gap: 8 }
const CHECKBOX_STYLE = { width: 14, height: 14, flex: '0 0 auto' }

function SettingsPage() {
  const settings = useValue($prefs)
  const [draft, setDraft] = useState(settings)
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
          children: zh(`允许范围 ${min}–${max}，超出会被夹到边界`, `Range ${min}–${max}; out-of-range values are clamped`)
        })
      ]
    })

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 },
    children: [
      jsx('div', {
        style: HINT_STYLE,
        children: zh(
          '按配置（profile）保存，保存后立即生效；恢复默认可随时退回。',
          'Saved per profile and applied immediately; Reset restores the defaults.'
        )
      }),
      checkbox('toolRows', zh('隐藏运行中的工具行', 'Hide the live turn\'s tool rows')),
      checkbox('coreRow', zh('隐藏核心的气泡下状态行', 'Hide core\'s activity row under the bubble')),
      number(
        'lineHeightPx',
        zh('行高度（px）', 'Line height (px)'),
        LINE_HEIGHT_MIN_PX,
        LINE_HEIGHT_MAX_PX
      ),
      number(
        'gapPx',
        zh('与正文的间距（px）', 'Gap below the text (px)'),
        GAP_MIN_PX,
        GAP_MAX_PX
      ),
      number(
        'settleMs',
        zh('回合结束后收起延迟（ms）', 'Hold the line after the turn ends (ms)'),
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
              host.notify({ kind: 'success', message: zh('已保存', 'Saved') })
            },
            children: zh('保存', 'Save')
          }),
          jsx(Button, {
            size: 'sm',
            variant: 'secondary',
            onClick: () => setDraft(savePrefs(PREF_DEFAULTS)),
            children: zh('恢复默认', 'Reset')
          })
        ]
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Bubble process',
  description: 'Collapses the running turn into one live status line under the assistant bubble (action, step, timers, progress) and hides its tool and thinking rows — Settings ▸ Plugins ▸ Bubble process.',
  register(ctx) {
    store = ctx.storage
    $prefs.set(readPrefs())

    let styleEl = null
    let unsubscribePrefs = null
    let disposed = false
    let line = null
    let liveMarked = null
    let tickArmed = false
    let repaintPending = false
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

      return window.setTimeout(fn, ms)
    }

    const setActivity = next => {
      if ($activity.get() === next) {
        return
      }

      setActivityAtom(next)
      paintText()
    }

    const setProgress = next => {
      if ($progress.get() === next) {
        return
      }

      $progress.set(next)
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
      const stepText = step > 0 ? zh(`第 ${step} 步`, `Step ${step}`) : ''
      setText(line.step, stepText)

      const since = $stepSince.get()
      const stepSeconds = since ? turnSeconds(since) : 0
      setText(line.stepTimer, since ? zh(`本步 ${stepSeconds}s`, `${stepSeconds}s step`) : '')

      const progress = $progress.get()
      setText(line.progress, progress)

      const aria = [text, stepText, progress].filter(Boolean).join(' · ')

      if (line.el.getAttribute('aria-label') !== aria) {
        line.el.setAttribute('aria-label', aria)
      }

      setText(line.timer, `${turnSeconds(turnStartedAt)}s`)
    }

    const resetLine = () => {
      if (line?.el.parentNode) {
        line.el.parentNode.removeChild(line.el)
      }
    }

    /** Only the rich (focused-chat) line's mark: other panes keep their own. */
    const clearLive = () => {
      if (liveMarked) {
        liveMarked.removeAttribute(`data-${LIVE_ATTR}`)
        liveMarked = null
      }
    }

    const clearAllLive = () => {
      clearLive()

      if (typeof document === 'undefined') {
        return
      }

      for (const el of document.querySelectorAll(`[data-${LIVE_ATTR}]`)) {
        el.removeAttribute(`data-${LIVE_ATTR}`)
      }
    }

    /** The visible thread that belongs to the focused chat. */
    const focusedThread = () => {
      if (typeof document === 'undefined') {
        return null
      }

      const stored = host.state.focusedStoredSessionId?.get?.() ?? null
      const tileAnchor = stored ? `session-tile:${stored}` : null
      let surfaces = [...document.querySelectorAll('[data-chat-surface]')]

      if (surfaces.length > 0) {
        const surface =
          (tileAnchor && surfaces.find(s => s.getAttribute('data-session-anchor') === tileAnchor)) ||
          surfaces.find(s => s.getAttribute('data-session-anchor') === 'workspace') ||
          surfaces.find(s => !s.hasAttribute('data-chat-unfocused'))
        const candidate = surface?.querySelector('[data-slot="thread"]') || null

        if (candidate && candidate.getClientRects().length > 0) {
          return candidate
        }
      }

      let thread = null

      for (const candidate of document.querySelectorAll('[data-slot="thread"]')) {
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

    /** The focused thread's newest turn pair + line anchor. */
    const resolveLive = (thread = null) => {
      if (typeof document === 'undefined') {
        return null
      }

      const target = thread || focusedThread()

      if (!target) {
        return null
      }

      const pairs = target.querySelectorAll('[data-slot="aui_turn-pair"]')
      const pair = pairs[pairs.length - 1]

      if (!pair) {
        return null
      }

      const contents = pair.querySelectorAll('[data-slot="aui_assistant-message-content"]')
      const anchor = pickAnchor(pair, line)

      return { thread: target, pair, anchor }
    }

    const markLive = pair => {
      if (liveMarked && liveMarked !== pair) {
        liveMarked.removeAttribute(`data-${LIVE_ATTR}`)
      }

      liveMarked = pair

      if (!pair.hasAttribute(`data-${LIVE_ATTR}`)) {
        pair.setAttribute(`data-${LIVE_ATTR}`, '')
      }
    }

    const ensureLine = anchor => {
      if (typeof document === 'undefined') {
        return
      }

      if (!line) {
        line = makeLine()
      }

      if (line.el.parentNode !== anchor) {
        anchor.appendChild(line.el)
      }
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

          const slot = typeof node.getAttribute === 'function' ? node.getAttribute('data-slot') : null

          if (slot === 'aui_assistant-message-content' || slot === 'aui_turn-pair') {
            return true
          }

          if (
            typeof node.querySelector === 'function' &&
            node.querySelector('[data-slot="aui_assistant-message-content"]')
          ) {
            return true
          }
        }

        return false
      })

    const paneStates = new Map()

    const anyPaneLive = () => $turn.get() || paneStates.size > 0

    const paintPaneText = state => {
      const text = state.label || label()
      const stepText = state.step > 0 ? zh(`第 ${state.step} 步`, `Step ${state.step}`) : ''
      const progress = state.progress || ''
      setText(state.line.label, text)
      setText(state.line.step, stepText)
      setText(state.line.stepTimer, '')
      setText(state.line.progress, progress)
      const aria = [text, stepText, progress].filter(Boolean).join(' · ')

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

        if ($turn.get()) {
          paintText()
        }

        paintOtherTimers()
        armTick()
      }, 1000)
    }

    /** Does this thread look busy from its own DOM (no session id needed)? */
    const threadIsRunning = thread => {
      if (typeof document === 'undefined' || thread.getClientRects().length === 0) {
        return false
      }

      if (thread.querySelector('[data-message-streaming="true"]')) {
        return true
      }

      const pairs = thread.querySelectorAll('[data-slot="aui_turn-pair"]')
      const pair = pairs[pairs.length - 1]

      if (!pair) {
        return false
      }

      if (pair.querySelector('[data-slot="aui_response-loading"]')) {
        return true
      }

      const act = pair.querySelector('[data-slot="aui_turn-activity"]')

      if (act && !String(act.className || '').includes('sr-only')) {
        return true
      }

      return Boolean(pair.querySelector('[data-slot="tool-progress"]'))
    }

    /** Label / step / progress for a non-focused running pane, from its DOM. */
    const readPaneContent = pair => {
      let text = ''
      const summary = pair.querySelector('[data-tool-summary]')

      if (summary) {
        const title = summary.querySelector('.tool-summary-title') || summary
        text = clip(title.textContent || '', 44)
      }

      if (!text) {
        const titles = pair.querySelectorAll('[data-slot="tool-title"]')
        const last = titles[titles.length - 1]
        text = last ? clip(last.textContent || '', 44) : ''
      }

      if (!text) {
        text = zh('思考中', 'Thinking')
      }

      const progressEl = pair.querySelector('[data-slot="tool-progress"]')

      return {
        text,
        step: pair.querySelectorAll('[data-tool-row]').length,
        progress: progressEl ? clip(progressEl.textContent || '', 28) : ''
      }
    }

    const dropPaneState = (thread, state) => {
      if (state.pair?.hasAttribute(`data-${LIVE_ATTR}`)) {
        state.pair.removeAttribute(`data-${LIVE_ATTR}`)
      }

      if (state.line?.el.parentNode) {
        state.line.el.parentNode.removeChild(state.line.el)
      }

      paneStates.delete(thread)
    }

    /**
     * Every OTHER visible chat pane that is running gets its own line and
     * `data-bp-live` mark. Focused chat keeps the event-derived rich line;
     * these panes are read from their own DOM (labels, step count, progress)
     * because gateway events carry runtime session ids the DOM does not.
     */
    const paintOtherPanes = skipThread => {
      if (typeof document === 'undefined') {
        return
      }

      const settle = prefs().settleMs

      for (const thread of document.querySelectorAll('[data-slot="thread"]')) {
        if (thread === skipThread) {
          continue
        }

        if (!isAttached(thread)) {
          const stale = paneStates.get(thread)

          if (stale) {
            dropPaneState(thread, stale)
          }

          continue
        }

        const running = threadIsRunning(thread)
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

        const pairs = thread.querySelectorAll('[data-slot="aui_turn-pair"]')
        const pair = pairs[pairs.length - 1]

        if (!pair) {
          continue
        }

        if (!state) {
          state = {
            pair: null,
            line: null,
            label: '',
            step: 0,
            progress: '',
            startedAt: Date.now(),
            lastSeenAt: Date.now(),
            sweepArmed: false
          }
          paneStates.set(thread, state)
        }

        state.sweepArmed = false
        state.lastSeenAt = Date.now()

        if (state.pair && state.pair !== pair) {
          if (state.pair.hasAttribute(`data-${LIVE_ATTR}`)) {
            state.pair.removeAttribute(`data-${LIVE_ATTR}`)
          }

          state.startedAt = Date.now()
        }

        state.pair = pair

        if (!pair.hasAttribute(`data-${LIVE_ATTR}`)) {
          pair.setAttribute(`data-${LIVE_ATTR}`, '')
        }

        const anchor = pickAnchor(pair, state.line)

        if (!state.line) {
          state.line = makeLine()
        }

        if (state.line.el.parentNode !== anchor) {
          anchor.appendChild(state.line.el)
        }

        const content = readPaneContent(pair)
        state.label = content.text
        state.step = content.step
        state.progress = content.progress
        paintPaneText(state)
      }

      for (const [thread, state] of [...paneStates]) {
        if (!isAttached(thread)) {
          dropPaneState(thread, state)
        }
      }
    }

    /**
     * The settled "Worked for Xs" line is a read-only time readout now, so its
     * fold must never be open. A fold left open (a stored open state, or one
     * opened before the stylesheet loaded) would show its process rows with no
     * handle to close it, so click its toggle shut once. The data mark stops a
     * second click before React has updated the toggle's aria-expanded.
     */
    const collapseOpenWorkFolds = () => {
      if (typeof document === 'undefined') {
        return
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

      collapseOpenWorkFolds()

      const focusThread = focusedThread()

      if ($turn.get()) {
        if (focusThread) {
          const focusState = paneStates.get(focusThread)

          if (focusState) {
            dropPaneState(focusThread, focusState)
          }
        }

        const target = resolveLive(focusThread)

        if (target) {
          markLive(target.pair)
          ensureLine(target.anchor)
          paintText()
        }
      } else {
        clearLive()
        resetLine()
      }

      // When the focused chat's own rich line is off, its pane falls back to
      // the same DOM-derived line so a brief latch gap never reveals the rows.
      paintOtherPanes($turn.get() ? focusThread : null)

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
      if (line && !isAttached(line.el)) {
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
    const observer =
      typeof document !== 'undefined' && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(records => {
            if (disposed) {
              return
            }

            if (records.every(record => isOwnLineTarget(record.target))) {
              return
            }

            if (anyLineDetached()) {
              paint()

              return
            }

            if (addsAnchor(records)) {
              paint()

              return
            }

            scheduleRepaint()
          })
        : null

    observer?.observe(document.body, { childList: true, subtree: true })

    if (typeof document !== 'undefined') {
      document.addEventListener('click', blockWorkFoldToggle, true)
    }

    unsubscribePrefs = $prefs.subscribe(() => {
      if (styleEl) {
        styleEl.textContent = buildCss(prefs())
      }

      paint()
    })

    const isMine = event => {
      const eventSession = event?.session_id
      const focused = host.state.focusedSessionId.get()
      return !focused || !eventSession || focused === eventSession
    }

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

    const pendingKey = event => sessionKey(event) || 'unknown'

    const bumpPending = (event, delta) => {
      pinUnscoped(event)
      const key = pendingKey(event)
      const next = (pendingBySession[key] || 0) + delta

      pendingBySession[key] = next > 0 ? next : 0
    }

    const dropWait = event => {
      const session = sessionKey(event)
      if (session) {
        waitingBySession.delete(session)
      }
    }

    const resetPending = session => {
      for (const key of Object.keys(pendingBySession)) {
        if (!session || key === session) {
          delete pendingBySession[key]
        }
      }

      if (!session) {
        waitingBySession.clear()
      } else {
        waitingBySession.delete(session)
      }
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

      clearLive()
      resetLine()
      turnStartedAt = 0
      $activity.set('')
      $step.set(0)
      $stepSince.set(0)
      $progress.set('')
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
        $progress.set('')
        $turn.set(true)
        paint()
      }

      armClose()
    }

    let wasFocusedBusy = focusedBusy()
    let lastFocused = host.state.focusedSessionId.get()

    const syncBusy = () => {
      const focused = host.state.focusedSessionId.get()

      if (focused !== lastFocused) {
        lastFocused = focused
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
        resetPending(focused)
        setActivity('')
        turnStartedAt = Date.now()
        $step.set(0)
        $stepSince.set(0)
        $progress.set('')
      }

      wasFocusedBusy = busyNow

      if (focusedLive()) {
        live()
      }
    }

    const onLive = (type, handler) =>
      ctx.onEvent(type, event => {
        if (!isMine(event) || event.replayed) {
          return
        }

        // Any real turn activity means the user is no longer the one being
        // waited on.
        dropWait(event)

        live()
        handler?.(event)
      })

    /** A user-facing request (approval card, clarify, secret/sudo/vault code):
     *  the turn is paused but NOT over, so the line stays and says what it is
     *  waiting for until the next real activity clears the wait. */
    const onWaiting = (type, text) =>
      ctx.onEvent(type, event => {
        if (!isMine(event) || event.replayed) {
          return
        }

        const session = sessionKey(event)
        if (session) {
          waitingBySession.add(session)
        }

        live()
        setActivity(text)
      })

    ctx.onEvent('tool.start', event => {
      if (event.replayed) {
        return
      }

      bumpPending(event, 1)

      if (isMine(event)) {
        dropWait(event)

        live()
        $step.set($step.get() + 1)
        $stepSince.set(Date.now())
        $progress.set('')
        setActivity(describeTool(event.payload))
        paintText()
      }
    })

    onLive('tool.generating', event => {
      const name = String(event?.payload?.name || '')

      setActivity(name ? zh(`准备 ${name}`, `Preparing ${name}`) : zh('准备工具参数', 'Preparing a tool call'))
    })

    ctx.onEvent('tool.complete', event => {
      if (event.replayed) {
        return
      }

      bumpPending(event, -1)

      if (isMine(event)) {
        dropWait(event)

        live()
        $stepSince.set(0)
        $progress.set('')
        setActivity('')
        paintText()
      }
    })

    onLive('tool.progress', event => {
      const payload = event?.payload || {}
      const pct =
        typeof payload.percent === 'number'
          ? Math.round(payload.percent)
          : typeof payload.progress === 'number' && typeof payload.total === 'number' && payload.total > 0
            ? Math.round((payload.progress / payload.total) * 100)
            : null
      const message = clip(payload.message || '', 28)

      setProgress([message, pct != null ? `${pct}%` : ''].filter(Boolean).join(' '))
    })
    onLive('message.start', event => {
      pinUnscoped(event)
    })
    onLive('message.interim')
    onLive('message.delta', () => setActivity(zh('生成回复', 'Writing the reply')))
    onLive('thinking.delta', () => setActivity(''))
    onLive('reasoning.delta')

    onWaiting('approval.request', zh('等待批准', 'Waiting for approval'))
    onWaiting('clarify.request', zh('等待你的回复', 'Waiting for your answer'))
    onWaiting('connection.request', zh('等待确认连接', 'Waiting for connection approval'))
    onWaiting('secret.request', zh('等待填写凭据', 'Waiting for a credential'))
    onWaiting('sudo.request', zh('等待确认权限', 'Waiting for approval'))
    onWaiting('vault.code.request', zh('等待验证码', 'Waiting for a code'))
    onWaiting('vault.save_login.request', zh('等待登录信息', 'Waiting for sign-in'))
    onWaiting('vault.unlock.request', zh('等待解锁', 'Waiting to unlock'))

    onLive('status.update', event => {
      if (event.payload?.kind === 'compacting') {
        setActivity(zh('整理上下文', 'Summarizing the thread'))
      }
    })

    /** The wait ended without a real activity event (cancel / timeout / another
     *  viewer answered): drop the wait flag for THAT chat only — never sweep
     *  every session — so the latch can settle instead of holding the line
     *  open until the next turn. */
    const clearWaiting = event => {
      const session = sessionKey(event)

      if (session) {
        waitingBySession.delete(session)
      }
    }

    ctx.onEvent('request.cancel', event => {
      if (event.replayed || !isMine(event)) {
        return
      }

      clearWaiting(event)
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
        if (event.replayed || !isMine(event)) {
          return
        }

        clearWaiting(event)
        setActivity('')

        if ($turn.get()) {
          live()
        }
      })
    }

    ctx.onEvent('message.complete', event => {
      if (event.replayed || !isMine(event)) {
        return
      }

      // Core seals every open tool part at message.complete (a `tool.complete`
      // lost to a degraded socket would otherwise pin the latch forever), so
      // reconcile this chat's in-flight count and wait flag here too.
      const session = sessionKey(event)

      if (session) {
        resetPending(session)
      }

      // The unscoped stream pinned to that chat is over; the next one starts
      // from a fresh `message.start` pin.
      unscopedOwner = null
      setActivity('')
    })

    const unsubscribe = [
      host.state.busy,
      host.state.busyBySession,
      host.state.focusedSessionId,
      host.state.awaitingResponse
    ].map(state => state.subscribe(syncBusy))

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs-process',
        title: 'Bubble process',
        icon: 'comment-discussion',
        order: 72,
        render: () => jsx(SettingsPage, {})
      })
    }

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        disposed = true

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
        resetLine()
        for (const [thread, state] of [...paneStates]) {
          dropPaneState(thread, state)
        }
        clearAllLive()
        if (styleEl) {
          styleEl.remove()
        }

        closeArmed = false
        resetPending()
        $turn.set(false)
      })
    }

    // The plugin can be enabled mid-turn, and a session can already be busy.
    collapseOpenWorkFolds()
    if (focusedLive()) {
      live()
    }
  }
}
