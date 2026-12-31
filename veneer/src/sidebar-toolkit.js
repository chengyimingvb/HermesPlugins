/**
 * sidebar-toolkit — fixes and enhancements for the conversation (Sessions)
 * sidebar of the Hermes desktop app.
 *
 * 1. Agent-card outline: the Portal sidebar's agent card draws its brand
 *    outline through an SVG stroke, and loses its own neutral rule when it
 *    was expanded once.
 *  - Expanding a card replays a redraw that starts at opacity .6, fades to 0
 *    over 90ms and draws again (a visible flash in stock).
 *  - Collapsing keeps the SVG at opacity .60 (`settleOutline(rect, keep)` with
 *    `shown.current` true) and leaves `data-outline-visible` on the heading,
 *    so core's outline never fades.
 *  - Core's `[data-outline-visible]` rule also makes the card's own 1px rule
 *    transparent while the SVG paints, so a card that was expanded and then
 *    collapsed loses its faint neutral rim (a never-expanded card keeps it).
 *
 * The SDK has no slot for the agent card's chrome, so this is a stylesheet
 * job: hide the SVG outline (`.portal-agent-outline`) outright, paint the
 * expanded card's 1px brand outline from the disclosure button's
 * `aria-expanded="true"` (static, no redraw), and where core's
 * `[data-outline-visible]` would blank the card's own rule, restore it
 * (`outline-color: var(--portal-agent-card-rule)`). So:
 *   - expanded cards show the brand outline (60% brand);
 *   - collapsed and non-foldable cards keep the card's own 1px rule;
 *   - the running-agent arc still overlays that rule while a chat is live;
 *   - the keyboard focus-visible ring still wins.
 *
 * 2. Project chat fold: inside each Agent card, every project shows at most
 *    `limit` (default 5) chats by display order; rows past that position fold
 *    (idle ones — no time window). Running chats, the selected chat and unsent
 *    drafts never fold, and keep their display position, so selecting a chat
 *    inside the first `limit` never shifts the fold boundary; an active row
 *    past the limit is shown on top of the `limit`. A `Show more (N)` row
 *    after the project's chats reveals the folded ones, `Show less` folds
 *    them again. The number lives on the Veneer settings page
 *    (ctx.storage, saved per profile).
 *
 * The SDK has no list-level slot either (only per-row decorations), so this
 * half reads and marks the Portal project lists from the DOM: a debounced
 * sweep reads each top-level project chat row (`.portal-session-item` /
 * `.portal-session-cluster`), stamps `data-stk-hidden` on the folded ones
 * (CSS hides them) and keeps one `data-stk-more` button per project. A
 * windowed list (past 60 chats core mounts only the visible slice) and a
 * search in progress are left untouched.
 *
 * No core edit. Disable the plugin to restore the stock behaviour.
 *
 * 3. Project row mouse-focus vs. its live roll-up: a mouse click on a project
 *    row leaves its button focused, and core's `:focus-within` rule then holds
 *    the collapsed roll-up (running status), count and chevron at opacity 0
 *    after the pointer leaves, so a running project looked idle until focus
 *    moved (e.g. clicking an agent toggle). A scoped stylesheet override puts
 *    them back for that mouse-focus case only; keyboard focus (:focus-visible)
 *    keeps core's behaviour.
 *
 * 4. Live-turn hold: core's sidebar status can fall back to idle/unread while
 *    the turn is still running (a lost busy claim, a reconnect downgrade or an
 *    id the dot map cannot match). The plugin latches a turn from a genuine
 *    in-turn gateway frame (message / thinking / tool start-progress / waiting
 *    request / `session.info` `running: true`), closing it on a terminal frame
 *    (`message.complete`, `error`, `session.reclaimed`, `request.cancel`,
 *    `approval.settled`, `clarify.settled`), on `gateway.ready`, or after
 *    IDLE_CLOSE_MS of quiet while core does not claim that runtime busy (that
 *    busy spare is bounded by BUSY_SPARE_MS). Frames that merely ride on or
 *    outlive a turn never open a latch: `session.usage` (idle prompt-cache
 *    keep-alive, cold-cache notice), `status.update` (post-turn /goal and
 *    /loop verdicts, heartbeats, process notices) and `tool.complete`. An
 *    unscoped frame is attributed to the focused runtime, as core does.
 *    Replayed frames (reconnect catch-up) may close but never open a latch:
 *    they are history, and opening on one painted an ended conversation as
 *    running. For a row the latch knows is live while the row's own mark is
 *    not, the sweep stamps `data-stk-live` on the row and a CSS rule paints
 *    the running spinner and "处理中" label in core's tokens; core's own
 *    running state is never overwritten and takes over the moment it reports
 *    it. `session.info` `running: false` is deliberately NOT a close signal —
 *    a false report mid-turn is the case this exists for; it still keeps
 *    core's busy flag authoritative while true.
 *
 * 5. Project expand / collapse animation: core mounts `.portal-project-chats`
 *    only while a project is open (`ProjectChats: if (!open) return null`), so
 *    the list pops in and vanishes with no motion. The sweep tweens a
 *    first-seen chats node from 0 to its height; a capture-phase click on an
 *    open project row tweens it down to 0 and then replays the click for core
 *    to unmount. Knob `projectAnim` on the Settings page; reduced motion
 *    skips both directions.
 *
 * 6. Agent disclosure curve: core builds the Agent card's expand / collapse
 *    height tween as WAAPI on the disclosure clip. The sweep rewrites that
 *    animation's easing in place (`updateTiming`), using the per-direction
 *    curves on the settings page; a collapse click has no DOM mutation to
 *    sweep on, so a microtask after the click re-runs the pass. Core frame
 *    timings (400/190ms) and every other tween stay as shipped.
 *
 * Plain ESM, loaded uncompiled. No bare imports beyond `@hermes/plugin-sdk`,
 * `react` and `react/jsx-runtime`.
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, Button, Checkbox, host, Input, usePluginI18n, useValue } from '@hermes/plugin-sdk'

const ID = 'sidebar-toolkit'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'sidebar'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'sidebar-toolkit-css'

/**
 * Portal shell only: an agent card is `[data-slot='agent-heading']` inside
 * `.portal-sidebar`. Core's SVG stroke is always hidden; the expanded card
 * (disclosure button `aria-expanded="true"`) paints the brand outline, and
 * wherever core's `[data-outline-visible]` rule would blank the card's own
 * 1px rule, that rule is restored from the card's token (the focus-visible
 * ring still wins).
 */
const CSS = `.portal-sidebar [data-slot='agent-heading'] .portal-agent-outline {
  display: none;
}
.portal-sidebar [data-slot='agent-heading'][data-outline-visible]:not(:has(.portal-agent-chat:focus-visible)) {
  outline-color: var(--portal-agent-card-rule);
}
.portal-sidebar [data-slot='agent-heading'][data-outline-visible]:has(.portal-agent-collapse[aria-expanded='true']):not(:has(.portal-agent-chat:focus-visible)) {
  outline-color: color-mix(in srgb, var(--portal-text-brand) 60%, transparent);
}
.portal-project-chats .portal-session-item[data-stk-hidden='true'],
.portal-project-chats .portal-session-cluster[data-stk-hidden='true'] {
  display: none;
}
/* A mouse click on a project row leaves the row's button focused (Chromium on
   Windows), so core's :focus-within rule kept the collapsed roll-up, count and
   chevron at opacity 0 after the pointer left — a running project's roll-up
   only came back once focus moved (e.g. clicking an agent toggle). Only a
   keyboard focus (:focus-visible) should give way to the row actions. */
@media (hover: hover) and (pointer: fine) {
  .portal-sidebar
    .portal-project-item:focus-within:not(:hover):not(:has(:focus-visible)):not(:has([data-state='open']))
    .portal-collapsed-rollup,
  .portal-sidebar
    .portal-project-item:focus-within:not(:hover):not(:has(:focus-visible)):not(:has([data-state='open']))
    .portal-project-count,
  .portal-sidebar
    .portal-project-item:focus-within:not(:hover):not(:has(:focus-visible)):not(:has([data-state='open']))
    .portal-project-chevron {
    opacity: 1;
  }
  .portal-sidebar
    .portal-project-item:focus-within:not(:hover):not(:has(:focus-visible)):not(:has([data-state='open']))
    .portal-project-actions {
    opacity: 0;
  }
}
/* Live-turn hold: a row whose turn the event latch knows is open, while core's
   own mark fell back to idle/unread/draft, paints the running arc and the
   "working" label over it (core's running states are never touched). */
@keyframes stk-live-spin {
  to {
    transform: rotate(360deg);
  }
}
.portal-agent-sessions .portal-session-item[data-stk-live='true'] > .portal-session-row {
  color: var(--portal-sidebar-row-selected-ink);
}
.portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status'] > * {
  opacity: 0;
}
.portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status']::after {
  content: '';
  display: block;
  flex: none;
  box-sizing: border-box;
  width: 0.6875rem;
  height: 0.6875rem;
  border: 1.6px solid color-mix(in srgb, var(--portal-text-brand) 28%, transparent);
  border-top-color: var(--portal-text-brand);
  border-radius: 50%;
  animation: stk-live-spin var(--portal-motion-spin, 1.2s) linear infinite;
}
.portal-session-item[data-stk-live='true'] .portal-type-slot > * {
  visibility: hidden;
}
.portal-session-item[data-stk-live='true'] .portal-type-slot::after {
  content: attr(data-stk-live-label);
  grid-area: 1 / 1;
  color: var(--portal-text-brand);
  font: inherit;
  font-variant-numeric: tabular-nums;
  letter-spacing: var(--portal-tracking-ui);
  white-space: nowrap;
}
/* Running agent card: core's own travelling arc (.arc-border / .arc-row),
   tinted with the portal brand colour and fitted to the card's radius. The
   sweep inserts the node while any chat under the agent is live and removes it
   when the turn settles; the expanded brand outline stays underneath, so both
   read as one border. Reusing core's classes keeps core's reduced-motion kill
   and the window-hidden pause for this ring too. */
.portal-sidebar [data-slot='agent-heading'] > .arc-border.arc-row.stk-agent-arc {
  --arc-c1: var(--portal-text-brand);
  --arc-c2: color-mix(in srgb, var(--portal-text-brand) 45%, transparent);
  --arc-radius: var(--portal-sidebar-agent-radius);
  --arc-width: 1.5px;
  z-index: 2;
}
@media (prefers-reduced-motion: reduce) {
  .portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status']::after {
    animation: none;
  }
}
/* Renderer animations paused (hidden window): stop the live spinner with
   core's own pause hook (lib/renderer-loop-pause.ts). */
:root[data-renderer-animations-paused] .portal-session-item[data-stk-live='true'] .portal-session-row [data-slot='session-status']::after {
  animation: none !important;
}`

/** Core's project paging row (sidebar.loadOlder) — shown by core under an expanded
 *  project while its backend list has more chats. Hidden only while hideLoadOlder is on;
 *  core's own rule sets display: flex with no !important. */
const LOAD_OLDER_CSS = `.portal-sidebar [data-slot='portal-project-load-older'] {
  display: none;
}`

function buildCss(prefs) {
  return prefs && prefs.hideLoadOlder ? `${CSS}\n${LOAD_OLDER_CSS}` : CSS
}

// ── i18n ─────────────────────────────────────────────────────────────────

const MESSAGES = {
  zh: {
    settings: {
      intro: '按配置（profile）保存，保存后立即生效。控制每个 Agent 下每个项目直接显示多少个较早的对话。',
      limitLabel: '最多显示（对话数）',
      limitHint: '每个项目按显示顺序直接显示前 N 个对话（默认 5）；排在其后的运行中、当前选中和未发送的对话仍会显示。',
      windowedHint: '加载超过 60 条对话的项目（虚拟列表）暂不折叠，保持原样显示。',
      hideLoadOlderLabel: '隐藏「加载更早对话」',
      hideLoadOlderHint: '在展开的项目对话列表下隐藏核心的分页按钮（仅全新界面）；关闭则恢复显示。',
      agentArcLabel: 'Agent 运行中流光',
      agentArcHint: 'Agent 下有对话正在运行时，在其卡片边缘叠加品牌色流光（保留展开时的描边）。',
      projectAnimLabel: '项目展开 / 收起动画',
      projectAnimHint: '展开或收起侧栏中的项目时，对话列表以高度和淡入淡出过渡；关闭则恢复即时显隐。',
      agentExpandEaseLabel: 'Agent 展开曲线',
      agentExpandEaseHint: '默认 cubic-bezier(0.45, 0, 0.55, 1)（原生）。可填 linear / ease / ease-in / ease-out / ease-in-out 或 cubic-bezier(x1, y1, x2, y2)，x 需在 0–1；无效值回落默认。',
      agentCollapseEaseLabel: 'Agent 收起曲线',
      agentCollapseEaseHint: '默认 ease-in（原生）。填法同展开曲线；无效值回落默认。'
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' },
    more: n => `显示更多 (${n})`,
    less: '收起',
    working: '处理中'
  },
  en: {
    settings: {
      intro: 'Saved per profile and applied immediately. Controls how many older chats each project under an agent shows directly.',
      limitLabel: 'Show at most (chats)',
      limitHint: 'How many chats a project shows directly by display order; default 5. Running, selected and unsent chats past that position still show.',
      windowedHint: 'Projects with more than 60 loaded chats (windowed list) are left unfolded.',
      hideLoadOlderLabel: 'Hide the Load older button',
      hideLoadOlderHint: 'Hides core project paging row under an expanded project (Portal shell only); off restores it.',
      agentArcLabel: 'Running-agent arc',
      agentArcHint: 'While a chat under an Agent is running, overlays a brand-coloured travelling arc on the Agent card (the expanded outline stays).',
      projectAnimLabel: 'Project expand / collapse animation',
      projectAnimHint: 'Height and fade tween when a sidebar project expands or collapses; off restores the instant swap.',
      agentExpandEaseLabel: 'Agent expand curve',
      agentExpandEaseHint: 'Default cubic-bezier(0.45, 0, 0.55, 1) (stock). Accepts linear / ease / ease-in / ease-out / ease-in-out or cubic-bezier(x1, y1, x2, y2) with x in 0-1; an invalid value falls back to the default.',
      agentCollapseEaseLabel: 'Agent collapse curve',
      agentCollapseEaseHint: 'Default ease-in (stock). Same syntax as the expand curve; an invalid value falls back to the default.'
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' },
    more: n => `Show more (${n})`,
    less: 'Show less',
    working: 'Working'
  }
}

let i18nRef = null
let i18nOwner = null

const FALLBACK_STRINGS = {
  more: n => `显示更多 (${n})`,
  less: '收起',
  working: '处理中'
}

/** Static DOM copy (the fold row) has no React hook: use the module translator. */
function translate(key, ...args) {
  const runtime = i18nRef

  if (runtime && typeof runtime.t === 'function') {
    try {
      const out = runtime.t(`${I18N_NS}.${key}`, ...args)

      if (typeof out === 'string' && out && out !== key) {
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
  const fallback = bundle[key] ?? FALLBACK_STRINGS[key]

  return typeof fallback === 'function' ? fallback(...args) : fallback || key
}

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Read through a COERCING reader: a hand-edited record must not poison the
// sweep. The field clamps to its range on read and on write.

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = {
  limit: 5,
  agentArc: true,
  projectAnim: true,
  hideLoadOlder: true,
  // Core's own curves (portal-sidebar-motion.ts): expand cubic-bezier(.45,0,.55,1), collapse ease-in.
  agentExpandEase: 'cubic-bezier(0.45, 0, 0.55, 1)',
  agentCollapseEase: 'ease-in'
}
const LIMIT_MIN = 1
const LIMIT_MAX = 50

function clampLimit(value) {
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, n)) : PREF_DEFAULTS.limit
}

const EASING_KEYWORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out'])
/** Inputs longer than this are not a curve; rejects before the regex runs (ReDoS guard). */
const EASING_MAX_LEN = 64
/** magnitude cap keeps every number in fixed notation (toFixed throws above 1e21) */
const EASING_NUMBER_MAX = 1e6
const BEZIER_RE =
  /^cubic-bezier\(\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*(-?(?:\d+(?:\.\d+)?|\.\d+))\s*\)$/

/** Fixed-notation text for a parsed number: String() switches to exponent form
 *  below 1e-6 (or from 1e21), which the regex would reject on the next read. */
function formatEasingNumber(value) {
  const raw = String(value)

  if (!raw.includes('e')) {
    return raw
  }

  const fixed = value.toFixed(10).replace(/\.?0+$/, '')

  // a tiny negative y rounds to '-0'; canonical output must re-read identically
  return fixed === '-0' ? '0' : fixed
}

/** A CSS easing `updateTiming` accepts: the keywords or a cubic-bezier with x in 0..1. */
function normalizeEasing(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''

  if (text.length > EASING_MAX_LEN) {
    return fallback
  }

  if (EASING_KEYWORDS.has(text)) {
    return text
  }

  const match = BEZIER_RE.exec(text)

  if (!match) {
    return fallback
  }

  const nums = match.slice(1, 5).map(Number)

  if (
    !nums.every(Number.isFinite) ||
    nums.some(n => Math.abs(n) > EASING_NUMBER_MAX) ||
    nums[0] < 0 ||
    nums[0] > 1 ||
    nums[2] < 0 ||
    nums[2] > 1
  ) {
    return fallback
  }

  return `cubic-bezier(${nums.map(formatEasingNumber).join(', ')})`
}

let store = null

function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // A record saved by the hours-era builds still carries `hours`; only `limit`
  // is read now, and savePrefs rewrites the record without it.

  return {
    limit: clampLimit(source.limit),
    agentArc: typeof source.agentArc === 'boolean' ? source.agentArc : PREF_DEFAULTS.agentArc,
    projectAnim: typeof source.projectAnim === 'boolean' ? source.projectAnim : PREF_DEFAULTS.projectAnim,
    hideLoadOlder: typeof source.hideLoadOlder === 'boolean' ? source.hideLoadOlder : PREF_DEFAULTS.hideLoadOlder,
    agentExpandEase: normalizeEasing(source.agentExpandEase, PREF_DEFAULTS.agentExpandEase),
    agentCollapseEase: normalizeEasing(source.agentCollapseEase, PREF_DEFAULTS.agentCollapseEase)
  }
}

function readPrefs() {
  let raw = {}

  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (error) {
    console.warn('[sidebar-toolkit] prefs', error instanceof Error ? error.message : error)
  }

  return readPrefsFrom(raw)
}

function savePrefs(next) {
  const patch = next && typeof next === 'object' ? next : {}
  const clean = readPrefsFrom({ ...readPrefs(), ...patch })

  try {
    if (store) {
      store.set(PREF_KEY, clean)
    }
  } catch (error) {
    console.warn('[sidebar-toolkit] prefs save', error instanceof Error ? error.message : error)
  }

  $prefs.set(clean)

  return clean
}

const $prefs = atom(PREF_DEFAULTS)

// ── fold plan (pure) ─────────────────────────────────────────────────────
// `units` are a project's top-level conversations in displayed order, each
// `{ live, provisional, selected }`.
//
// A row the user owns (selected), a row still working (live) or an unsent
// draft never folds. Display position decides the rest: the first `limit`
// rows always stay and rows past that limit fold — active rows keep their
// position, so selecting a chat inside the first `limit` never shifts the
// fold boundary; an active row past the limit is shown on top of them.

const LIVE_STATES = new Set(['background', 'delegating', 'needs-input', 'stalled', 'working'])

function planProjectRows(units, limit) {
  const hidden = []
  let hiddenCount = 0

  units.forEach((unit, index) => {
    const fold = index >= limit && !(unit.selected || unit.live || unit.provisional)

    hidden.push(fold)

    if (fold) {
      hiddenCount += 1
    }
  })

  return { hidden, hiddenCount }
}

// ── DOM sweep ───────────────────────────────────────────────────────────

const HIDDEN_ATTR = 'data-stk-hidden'
const MORE_ATTR = 'data-stk-more'
const MORE_SELECTOR = `[${MORE_ATTR}]`
const UNIT_SELECTOR = '.portal-session-item, .portal-session-cluster'
const SWEEP_THROTTLE_MS = 150

/**
 * Leading-edge throttle for the DOM sweep: the first call runs immediately
 * (inside the observer microtask, before the browser paints), and calls made
 * within `windowMs` of that run coalesce into one trailing call. Core unmounts
 * a project's chats (`if (!open) return null`) and the agent body
 * (`{open && …}`), so the rows that mount on an expand carry no
 * `data-stk-hidden` mark — sweeping after a delay would paint them unfolded
 * first (the visible flash).
 */
function createSweeper(run, clock, defer, windowMs) {
  let cancel = null
  let lastRunAt = -Infinity

  const fire = () => {
    lastRunAt = clock()
    run()
  }

  return {
    schedule() {
      const remaining = windowMs - (clock() - lastRunAt)

      if (remaining <= 0) {
        if (cancel) {
          cancel()
          cancel = null
        }

        fire()

        return
      }

      if (cancel) {
        return
      }

      cancel = defer(() => {
        cancel = null
        fire()
      }, remaining)
    },
    flush() {
      if (cancel) {
        cancel()
        cancel = null
      }

      fire()
    },
    cancel() {
      if (cancel) {
        cancel()
        cancel = null
      }
    }
  }
}

/** Open projects (by agent + project name) whose folded chats the user revealed. */
const expandedProjects = new Set()
/** Height-animated disclosure clips core settles to `height: auto` when its tween ends. */
const CLIP_SELECTOR = '.portal-agent-body-clip, .portal-machine-agents-clip'
let ctxRef = null

/** Run `fn` after `ms` on the plugin host's timer when it has one. */
function scopedTimeout(fn, ms) {
  const owner = ctxRef

  if (owner && typeof owner.setTimeout === 'function') {
    return owner.setTimeout(fn, ms)
  }

  const id = setTimeout(fn, ms)

  return () => clearTimeout(id)
}

/**
 * Core's expand tween is computed in `PortalDisclosure`'s layout effect — before
 * this plugin's observer microtask has folded the freshly mounted rows — so its
 * target height still counts every folded chat. Left alone, the clip tweens to
 * the unfolded height and snaps back to the folded one at the end (the Agent
 * below is pulled down and back). Rewrite only an upward tween's last frame to
 * the height the clip really has now; a collapse tween (last frame `0px`) and an
 * already-matching target are left untouched.
 */
function retargetHeightFrames(frames, targetPx) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return null
  }

  const last = frames[frames.length - 1]
  const match = last && typeof last.height === 'string' && !/\s/.test(last.height) ? Number.parseFloat(last.height) : NaN

  if (!Number.isFinite(match) || match <= 0 || match === targetPx) {
    return null
  }

  const next = frames.map(frame => {
    const out = { height: frame.height }

    if (typeof frame.offset === 'number') {
      out.offset = frame.offset
    }

    if (typeof frame.easing === 'string') {
      out.easing = frame.easing
    }

    return out
  })

  next[next.length - 1].height = `${targetPx}px`

  return next
}

/**
 * Direction of a disclosure clip's height tween, read from its last frame:
 * `0px` is a collapse (core's collapse keyframes end at zero), a positive px
 * is an expand. Anything else (a row tween, an unexpected shape) is `''`.
 */
function clipAnimationDirection(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return ''
  }

  const last = frames[frames.length - 1]
  const height = last && typeof last.height === 'string' ? Number.parseFloat(last.height) : NaN

  if (!Number.isFinite(height)) {
    return ''
  }

  return height === 0 ? 'collapse' : 'expand'
}

/** Rewrite the running clip tween's easing in place to the user's curve for its
 *  direction (read from the pre-retarget frames: a transient scrollHeight of 0
 *  must not turn an expand into a collapse). */
function applyClipEasing(effect, frames, prefs) {
  const direction = clipAnimationDirection(frames)

  if (!direction || !prefs || typeof effect.updateTiming !== 'function') {
    return
  }

  const easing = direction === 'collapse' ? prefs.agentCollapseEase : prefs.agentExpandEase

  if (typeof easing !== 'string' || !easing) {
    return
  }

  if (typeof effect.getTiming === 'function' && effect.getTiming()?.easing === easing) {
    return
  }

  try {
    effect.updateTiming({ easing })
  } catch {
    // An engine refusal leaves core's own curve in place.
  }
}

/** Snapshot running clip animations BEFORE this sweep mutates the DOM. */
function collectClipAnimations(sidebar) {
  const motions = []

  if (typeof sidebar.querySelectorAll !== 'function') {
    return motions
  }

  for (const clip of sidebar.querySelectorAll(CLIP_SELECTOR)) {
    if (typeof clip.getAnimations !== 'function') {
      continue
    }

    for (const animation of clip.getAnimations()) {
      if (animation.playState !== 'running') {
        continue
      }

      const effect = animation.effect

      if (!effect || typeof effect.getKeyframes !== 'function' || typeof effect.setKeyframes !== 'function') {
        continue
      }

      motions.push({ clip, effect })
    }
  }

  return motions
}

function retargetCollectedClips(motions, prefs) {
  // Measure every opening clip before changing any effect. Closing clips
  // already target zero and never need a layout read.
  const updates = motions.map(({ clip, effect }) => {
    const frames = effect.getKeyframes()
    const next = clipAnimationDirection(frames) === 'expand' ? retargetHeightFrames(frames, clip.scrollHeight) : null
    return { effect, frames, next }
  })

  for (const { effect, frames, next } of updates) {
    if (next) {
      effect.setKeyframes(next)
    }

    applyClipEasing(effect, frames, prefs)
  }
}

function retargetClipAnimations(sidebar, prefs) {
  retargetCollectedClips(collectClipAnimations(sidebar), prefs)
}

// ── project expand / collapse animation ─────────────────────────────────
// Core mounts a project's chats only while it is open
// (`ProjectChats: if (!open) return null`), so the list arrives with no
// entrance motion and its collapse is an instant unmount. Expand is a WAAPI
// height + opacity tween started by the sweep the first time a chats node is
// seen; collapse is a capture-phase click on the project row: tween the same
// list down to 0, then replay the click so core's own toggle unmounts it.
// Core's stylesheet prefers-reduced-motion kill does not cover WAAPI, so the
// reduce case is checked here and leaves both directions to core.

const PROJECT_MOTION_MS = 180
// linear: the project list's own expand / collapse curve (user-tuned: ease-out
// over the list read as a lagging start next to core's Agent disclosure).
const PROJECT_MOTION_EASE = 'linear'
const PROJECT_ROW_SELECTOR = '.portal-project-row'
const PROJECT_GROUP_SELECTOR = '[data-slot="portal-project-group"]'

/** Chats nodes already on screen (no entrance tween on load or hot reload). */
let knownProjectChats = new WeakSet()
/** Last open state reported by each project row: key → `aria-expanded === true`. */
const projectOpenStates = new Map()
/** One tween per list. Only a tween still heading down may replay a click. */
const projectMotions = new Map()

function reducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function projectMotionFrames(fromHeight, toHeight) {
  return [
    { height: `${fromHeight}px`, opacity: fromHeight > 0 ? 1 : 0 },
    { height: `${toHeight}px`, opacity: toHeight > 0 ? 1 : 0 }
  ]
}

/**
 * Start one height / opacity tween on a project's chats. The list is clipped
 * while it runs and released right after; `finish` fires before the frame is
 * painted, so a caller's finish listener can replay the click with no flash.
 */
function startProjectMotion(chats, fromHeight, toHeight, close = null) {
  if (typeof chats.animate !== 'function') {
    return null
  }

  projectMotions.get(chats)?.cancel()
  const overflow = chats.style.overflow
  const animation = chats.animate(projectMotionFrames(fromHeight, toHeight), {
    duration: PROJECT_MOTION_MS,
    easing: PROJECT_MOTION_EASE
  })
  chats.style.overflow = 'hidden'
  const settle = finished => {
    if (projectMotions.get(chats) !== entry) return
    projectMotions.delete(chats)
    if (chats.style.overflow === 'hidden') {
      chats.style.overflow = overflow
    }
    if (finished) entry.close?.()
  }
  const entry = {
    animation,
    close,
    cancel() {
      settle(false)
      animation.cancel()
    }
  }

  projectMotions.set(chats, entry)
  animation.addEventListener('finish', () => settle(true))
  animation.addEventListener('cancel', () => settle(false))

  return animation
}

/** Continue from the current height AND opacity on a rapid second click.
 *  Reversing at time zero would seek to the far endpoint, so an unpainted
 *  tween can simply be cancelled, leaving the original state in place. */
function toggleProjectMotion(chats, close) {
  const active = projectMotions.get(chats)
  if (active) {
    const { animation } = active
    const closing = Boolean(active.close)
    if (typeof animation.reverse === 'function' && animation.playState === 'running' &&
        animation.currentTime > 0 && animation.currentTime < PROJECT_MOTION_MS) {
      animation.reverse()
      active.close = closing ? null : close
      return true
    }

    const justStarted = animation.currentTime === 0 && animation.playbackRate > 0
    active.cancel()
    if (closing || justStarted) return closing
  }

  if (typeof chats.animate !== 'function' || typeof chats.getBoundingClientRect !== 'function') {
    return false
  }
  const height = chats.getBoundingClientRect().height
  return height > 0 && Boolean(startProjectMotion(chats, height, 0, close))
}

/**
 * True when a first-seen chats node is a real project expand: the project's
 * row last reported `aria-expanded="false"`. An ancestor remount (expanding an
 * Agent card mounts its whole body, projects included) leaves the last state
 * at `true`, so the list must not tween inside core's own body tween — that
 * inner height animation also polluted the clip height `retargetClipAnimations`
 * measured for core's tween (height 0 at sweep time), which made the Agent
 * expand jump.
 */
function projectExpandAnimates(key, prefs) {
  return Boolean(key) && projectOpenStates.get(key) === false && Boolean(prefs.projectAnim) && !reducedMotion()
}

/** The open project's row and chats when a click is about to collapse one. */
function projectCollapseTarget(event) {
  const start = event && event.target && typeof event.target.closest === 'function' ? event.target : null
  const row = start ? start.closest(PROJECT_ROW_SELECTOR) : null

  if (!row || row.getAttribute('aria-expanded') !== 'true') {
    return null
  }

  if (typeof row.closest === 'function' && !row.closest('.portal-sidebar')) {
    return null
  }

  const group = row.closest(PROJECT_GROUP_SELECTOR)
  const chats = group && typeof group.querySelector === 'function' ? group.querySelector('.portal-project-chats') : null

  return chats ? { row, chats } : null
}

function unitRow(unit) {
  if (!unit.classList.contains('portal-session-cluster')) {
    return unit
  }

  return unit.querySelector('.portal-session-item:not([data-branch-row])') || unit
}

// ── live-turn latch (gateway events) ─────────────────────────────────────
// Core's sidebar status can fall back to idle/unread while a turn is still
// running (a lost busy claim, a reconnect downgrade, an id the dot map could
// not match). The latch holds the turn open from its first LIVE signal until a
// terminal frame (`message.complete`, `error`, `session.reclaimed`,
// `request.cancel`, `approval.settled`, `clarify.settled`), `gateway.ready`,
// or IDLE_CLOSE_MS of quiet while core does not mark that runtime busy; that
// busy spare is itself bounded by BUSY_SPARE_MS. `session.info` `running:
// false` is deliberately NOT a close signal (a false report mid-turn is
// exactly the case here), while `running: true` opens the latch. Replayed
// frames (reconnect catch-up, stream rewind) are history: they close but
// never open a latch, or an ended conversation painted 处理中 when the viewer
// re-attached to it. Frames that merely ride on or outlive a turn NEVER open
// a latch (see TURN_ACTIVITY_EVENTS): the backend emits `session.usage` for
// idle prompt-cache keep-alives and cold-cache notices, `status.update` for
// post-turn /goal and /loop verdicts plus heartbeat/process notices, and
// `tool.complete` is a completion.

const LIVE_ATTR = 'data-stk-live'
const LIVE_LABEL_ATTR = 'data-stk-live-label'

/**
 * Frames that mean a turn is doing work RIGHT NOW. Deliberately excludes
 * `session.usage` (idle keep-alive / cold-cache notice), `status.update`
 * (post-turn /goal and /loop verdicts, heartbeat, process notices) and
 * `tool.complete` (a completion never starts work): each of those also fires
 * on an ended conversation and would re-open the latch there.
 */
const TURN_ACTIVITY_EVENTS = [
  'message.start', 'message.delta', 'message.interim', 'message.reaction',
  'thinking.delta', 'reasoning.delta', 'reasoning.available',
  'tool.start', 'tool.generating', 'tool.progress',
  'approval.request', 'clarify.request', 'connection.request', 'secret.request',
  'sudo.request', 'vault.code.request', 'vault.save_login.request', 'vault.unlock.request'
]

/** Frames that end the turn (or the wait it was holding) for their runtime. */
const CLOSE_EVENT_TYPES = [
  'message.complete', 'error', 'session.reclaimed', 'request.cancel',
  'approval.settled', 'clarify.settled'
]

/**
 * Quiet window after which a latched runtime closes when core does not claim
 * it busy. Core's own silence watchdog uses the same 5 minutes; a live turn
 * that goes quiet (a long tool emits nothing between tool.start and
 * tool.complete) still has core's busy flag, so it is spared and the window
 * restarts instead of the row dropping its spinner mid-work.
 */
const IDLE_CLOSE_MS = 5 * 60 * 1000

/**
 * Total time one latch may be spared by core's busy flag (3 windows). Core's
 * client busy flag can outlive its turn when the close frame was lost; an
 * unbounded spare kept that row 处理中 forever.
 */
const BUSY_SPARE_MS = 3 * IDLE_CLOSE_MS

const turnLatch = {
  /** Runtime session id → time of its last live frame; a key is a latched turn. */
  live: new Map(),
  storedByRuntime: new Map(),
  /** Runtime session id → busy-spared ms already spent on this latch. */
  spared: new Map()
}

/** Stored session id out of a row's `data-session-key` (`[connection, profile, id]`). */
const STORED_ID_CACHE_MAX = 1000
const storedIdCache = new Map()

function storedIdFromKey(raw) {
  if (typeof raw !== 'string' || !raw) {
    return ''
  }

  const cached = storedIdCache.get(raw)

  if (cached !== undefined) {
    return cached
  }

  let id = ''

  try {
    const parsed = JSON.parse(raw)

    id = Array.isArray(parsed) && typeof parsed[2] === 'string' ? parsed[2] : ''
  } catch (error) {
    id = ''
  }

  if (storedIdCache.size >= STORED_ID_CACHE_MAX) {
    storedIdCache.clear()
  }

  storedIdCache.set(raw, id)

  return id
}

function eventStoredId(event) {
  const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : null

  if (!payload) {
    return ''
  }

  if (typeof payload.stored_session_id === 'string' && payload.stored_session_id) {
    return payload.stored_session_id
  }

  const info = payload.info && typeof payload.info === 'object' ? payload.info : null

  return info && typeof info.stored_session_id === 'string' ? info.stored_session_id : ''
}

/**
 * The runtime id a frame speaks for: the frame's own `session_id`, the
 * reclaimed broadcast's nested `payload.session_id` (the global broadcast
 * carries `session_id: ''` at the top level), else the focused runtime for an
 * unscoped stream frame — core attributes an unscoped stream frame the same
 * way (gateway-events.ts `UNSCOPED_STREAM_EVENT_TYPES`).
 */
function eventRuntimeId(event) {
  if (event && typeof event.session_id === 'string' && event.session_id) {
    return event.session_id
  }

  const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : null

  if (payload && typeof payload.session_id === 'string' && payload.session_id) {
    return payload.session_id
  }

  if (typeof host === 'undefined' || !host || !host.state) {
    return ''
  }

  const atom = host.state.focusedSessionId
  const focused = atom && typeof atom.get === 'function' ? atom.get() : ''

  return typeof focused === 'string' ? focused : ''
}

/** Apply one gateway event to a latch; true when it changed (the caller repaints). */
function applyTurnEvent(event, latch, now = Date.now()) {
  if (!event || typeof event.type !== 'string') {
    return false
  }

  if (event.type === 'gateway.ready') {
    if (latch.live.size === 0 && (latch.spared ? latch.spared.size === 0 : true)) {
      return false
    }

    latch.live.clear()

    if (latch.spared) {
      latch.spared.clear()
    }

    return true
  }

  const runtime = eventRuntimeId(event)

  if (!runtime) {
    return false
  }

  let changed = false
  const stored = eventStoredId(event)

  if (stored && latch.storedByRuntime.get(runtime) !== stored) {
    latch.storedByRuntime.set(runtime, stored)
    changed = true
  }

  if (CLOSE_EVENT_TYPES.includes(event.type)) {
    // A replayed close still closes: closing is safe (core's busy flag takes
    // over) and this is how a close missed while the socket was down lands.
    if (latch.live.delete(runtime)) {
      changed = true
    }

    if (latch.spared) {
      latch.spared.delete(runtime)
    }

    return changed
  }

  const activity = TURN_ACTIVITY_EVENTS.includes(event.type)
  const running = event.type === 'session.info' && event.payload && event.payload.running === true

  if (!activity && !running) {
    return changed
  }

  // Replayed frames are history this viewer did not see live (reconnect
  // catch-up, rewind): they must never open a latch on an ended conversation.
  if (event.replayed) {
    return changed
  }

  if (!latch.live.has(runtime)) {
    changed = true
  }

  latch.live.set(runtime, now)

  if (latch.spared) {
    latch.spared.delete(runtime)
  }

  return changed
}

/** When a turn latched at `at` goes idle; the idle-close window's ONE rule. */
const idleDeadline = at => at + IDLE_CLOSE_MS

/**
 * Close latches quiet for IDLE_CLOSE_MS that core does not claim busy: the
 * fallback for a turn whose close frame never arrived (a lost `message.complete`
 * on a socket that never reconnected). A runtime core still reports busy is
 * spared and its window restarts, so a long silent tool keeps its spinner —
 * but only up to BUSY_SPARE_MS in total, because core's busy flag can itself
 * outlive its turn when the close frame was lost.
 */
function expireIdleTurns(latch, core, now = Date.now()) {
  let changed = false
  const busy = core && core.busyByRuntime

  if (!(latch.spared instanceof Map)) {
    latch.spared = new Map()
  }

  for (const [runtime, at] of [...latch.live]) {
    if (now < idleDeadline(at)) {
      continue
    }

    const spareMs = latch.spared.get(runtime) || 0

    if (busy && typeof busy === 'object' && busy[runtime] && spareMs < BUSY_SPARE_MS) {
      latch.spared.set(runtime, spareMs + Math.max(0, now - at))
      latch.live.set(runtime, now)

      continue
    }

    latch.live.delete(runtime)
    latch.spared.delete(runtime)
    changed = true
  }

  return changed
}

/** Nearest idle-close deadline among the latched turns (0 when none). */
function nextIdleDeadline(latch) {
  let next = 0

  for (const at of latch.live.values()) {
    const deadline = idleDeadline(at)

    if (at > 0 && (next === 0 || deadline < next)) {
      next = deadline
    }
  }

  return next
}

/**
 * Whether a stored session id is a live turn: core's focused busy claim, or a
 * latched runtime that maps to this stored id. Core's per-runtime busy map is
 * NOT a source of its own — it can outlive its turn when the close frame was
 * lost, and painting off it kept an ended conversation 处理中 with no expiry
 * path; the latch (with its bounded busy spare) is the one clock.
 *
 * The focused busy claim only counts while core's focus has SETTLED: selecting
 * another chat moves `focusedStoredSessionId` first and `focusedSessionId` (the
 * runtime) only after the resume resolves, so for that gap `focusedStored` is
 * the new chat while `focusedBusy` still describes the PREVIOUS, running one.
 * The claim belongs to this stored id only when the focused runtime IS this
 * session (its own id, or a runtime an event's `stored_session_id` mapped to it).
 *
 * The runtime↔stored mapping has ONE source: `eventStoredId` in applyTurnEvent
 * (session.info carries `stored_session_id`). Learning it from the focused atom
 * pair wrote the stale runtime onto the newly selected chat on every switch
 * away from a running turn, and the latch then painted that idle row as live.
 */
function storedTurnLive(storedId, latch, core) {
  if (!storedId || !latch) {
    return false
  }

  if (core && core.focusedStored === storedId && core.focusedBusy) {
    const runtime = core.focusedRuntime || ''

    if (
      !runtime ||
      runtime === storedId ||
      (latch.storedByRuntime && latch.storedByRuntime.get(runtime) === storedId)
    ) {
      return true
    }
  }

  for (const runtime of latch.live.keys()) {
    if (runtime === storedId || latch.storedByRuntime.get(runtime) === storedId) {
      return true
    }
  }

  return false
}

function coreTurnSnapshot() {
  const state = host && host.state
  const read = atom => (atom && typeof atom.get === 'function' ? atom.get() : undefined)

  return {
    focusedStored: String(read(state && state.focusedStoredSessionId) || ''),
    focusedRuntime: String(read(state && state.focusedSessionId) || ''),
    focusedBusy: Boolean(read(state && state.busy)),
    busyByRuntime: read(state && state.busyBySession) || null
  }
}

/** All per-row DOM facts a sweep needs, fetched with ONE query per row. */
const UNIT_INFO_SELECTOR =
  '[data-slot="session-status"], [data-session-key], [data-working="true"], [aria-current="page"], [data-provisional="true"], [data-slot="portal-project-draft-chat"], .portal-type-slot'

function createSweepMemo() {
  return { units: new Map(), core: null }
}

function createUnitFacts() {
  return { marks: [], ids: [], working: false, selected: false, provisional: false, typeSlot: null }
}

/** Fold one UNIT_INFO_SELECTOR node into a unit's facts. */
function applyUnitNode(facts, node) {
  const attr = name => (typeof node.getAttribute === 'function' ? node.getAttribute(name) : null)
  const slot = attr('data-slot')

  if (slot === 'session-status') {
    facts.marks.push(node)
  }

  if (slot === 'portal-project-draft-chat' || attr('data-provisional') === 'true') {
    facts.provisional = true
  }

  if (attr('data-working') === 'true') {
    facts.working = true
  }

  if (attr('aria-current') === 'page') {
    facts.selected = true
  }

  const key = attr('data-session-key')

  if (key) {
    const id = storedIdFromKey(key)

    if (id) {
      facts.ids.push(id)
    }
  }

  if (
    !facts.typeSlot &&
    node.classList &&
    typeof node.classList.contains === 'function' &&
    node.classList.contains('portal-type-slot')
  ) {
    facts.typeSlot = node
  }
}

/** Build the memo record for one unit from its collected facts. */
function finishUnitInfo(unit, facts) {
  const ownKey = typeof unit.getAttribute === 'function' ? unit.getAttribute('data-session-key') : null

  if (ownKey) {
    const ownId = storedIdFromKey(ownKey)

    if (ownId) {
      facts.ids.unshift(ownId)
    }
  }

  return {
    row: unitRow(unit),
    marks: facts.marks,
    ids: facts.ids,
    storedId: ownKey ? storedIdFromKey(ownKey) : '',
    coreState: facts.marks.length ? facts.marks[0].getAttribute('data-state') || '' : '',
    working: facts.working,
    selected: facts.selected,
    provisional: facts.provisional,
    typeSlot: facts.typeSlot
  }
}

function unitInfo(unit, memo) {
  const cache = memo && memo.units ? memo.units : null

  if (cache && cache.has(unit)) {
    return cache.get(unit)
  }

  const facts = createUnitFacts()
  const nodes = typeof unit.querySelectorAll === 'function' ? unit.querySelectorAll(UNIT_INFO_SELECTOR) : []

  for (const node of nodes) {
    applyUnitNode(facts, node)
  }

  const info = finishUnitInfo(unit, facts)

  if (cache) {
    cache.set(unit, info)
  }

  return info
}

/**
 * One query per project list fills the memo for every row it holds: the sweep
 * used to run one UNIT_INFO_SELECTOR query per row (600 for a 600-row
 * sidebar). Each matched node is folded into the list's top-level child it
 * sits INSIDE — a direct child of the list is the unit itself, which the old
 * per-unit querySelectorAll never returned, so it is skipped here too.
 */
function prefetchListUnits(list, memo) {
  const cache = memo && memo.units ? memo.units : null

  if (!cache || typeof list.querySelectorAll !== 'function') {
    return
  }

  const owners = new Map()
  const ownerOf = node => {
    let current = node && node.parentElement ? node.parentElement : null

    if (!current || current === list) {
      return null
    }

    while (current && current.parentElement !== list) {
      current = current.parentElement || null
    }

    return current
  }

  for (const node of list.querySelectorAll(UNIT_INFO_SELECTOR)) {
    const owner = ownerOf(node)

    if (!owner) {
      continue
    }

    let facts = owners.get(owner)

    if (!facts) {
      facts = createUnitFacts()
      owners.set(owner, facts)
    }

    applyUnitNode(facts, node)
  }

  for (const [unit, facts] of owners) {
    if (!cache.has(unit)) {
      cache.set(unit, finishUnitInfo(unit, facts))
    }
  }
}

function readUnit(unit, memo) {
  const info = unitInfo(unit, memo)
  const row = info.row
  let live = row.hasAttribute('data-working') || unit.hasAttribute('data-working') || info.working

  if (!live) {
    for (const mark of info.marks) {
      if (LIVE_STATES.has(mark.getAttribute('data-state') || '')) {
        live = true

        break
      }
    }
  }

  if (!live && info.ids.length > 0) {
    const core = (memo && (memo.core || (memo.core = coreTurnSnapshot()))) || coreTurnSnapshot()

    if (info.ids.some(id => storedTurnLive(id, turnLatch, core))) {
      live = true
    }
  }

  const selected = info.selected
  const provisional = row.hasAttribute('data-provisional') || info.provisional

  return { live, provisional, selected }
}

/**
 * Paint (or clear) the plugin's running effect on every row: only where core's
 * own mark is NOT a running state, so core's real status always wins.
 */
function sweepLiveMarks(sidebar, memo) {
  if (typeof sidebar.querySelectorAll !== 'function') {
    return
  }

  const core = (memo && (memo.core || (memo.core = coreTurnSnapshot()))) || coreTurnSnapshot()

  const label = translate('working')

  for (const item of sidebar.querySelectorAll('.portal-session-item')) {
    const info = unitInfo(item, memo)
    const coreState = info.coreState
    const coreLive = LIVE_STATES.has(coreState)
    const id = info.storedId
    const want = !coreLive && Boolean(id && storedTurnLive(id, turnLatch, core))

    if (want) {
      if (item.getAttribute(LIVE_ATTR) !== 'true') {
        item.setAttribute(LIVE_ATTR, 'true')
      }
    } else if (item.hasAttribute(LIVE_ATTR)) {
      item.removeAttribute(LIVE_ATTR)
    }

    const slot = info.typeSlot

    if (!slot) {
      continue
    }

    if (want) {
      if (slot.getAttribute(LIVE_LABEL_ATTR) !== label) {
        slot.setAttribute(LIVE_LABEL_ATTR, label)
      }
    } else if (slot.hasAttribute(LIVE_LABEL_ATTR)) {
      slot.removeAttribute(LIVE_LABEL_ATTR)
    }
  }
}

/**
 * Whether any chat under an agent is live: core's collapsed roll-up
 * (`data-working` on the heading), a row carrying core's live flag or this
 * plugin's latch mark (`data-stk-live`), or a session-status running state.
 */
function agentHasLiveChat(group) {
  if (group.querySelector(`[${LIVE_ATTR}="true"], [data-working="true"]`)) {
    return true
  }

  for (const mark of group.querySelectorAll('[data-slot="session-status"]')) {
    if (LIVE_STATES.has(mark.getAttribute('data-state') || '')) {
      return true
    }
  }

  return false
}

/**
 * Paint (or remove) the travelling brand arc on every agent card whose agent
 * has a live chat. Core's `.arc-border` classes are reused; a DIFFERENCE
 * write — the node is added only while missing and removed once, never
 * re-created, so a periodic sweep cannot restart the animation.
 */
function sweepAgentArcs(sidebar, prefs) {
  if (typeof sidebar.querySelectorAll !== 'function') {
    return
  }

  for (const heading of sidebar.querySelectorAll('[data-slot="agent-heading"]')) {
    const group = typeof heading.closest === 'function' ? heading.closest('[data-slot="agent-group"]') : null
    const live = Boolean(prefs.agentArc) && Boolean(group) && agentHasLiveChat(group)
    let arc = null

    for (const child of heading.children) {
      if (child.hasAttribute(AGENT_ARC_ATTR)) {
        arc = child

        break
      }
    }

    if (live) {
      if (!arc) {
        const node = document.createElement('span')
        node.className = 'arc-border arc-row stk-agent-arc'
        node.setAttribute('aria-hidden', 'true')
        node.setAttribute(AGENT_ARC_ATTR, '')
        heading.appendChild(node)
      }
    } else if (arc) {
      arc.remove()
    }
  }
}

const AGENT_ARC_ATTR = 'data-stk-agent-arc'
/** Nodes this plugin owns inside core markup — never an app mutation. */
const OUR_NODE_SELECTOR = `${MORE_SELECTOR}, [${AGENT_ARC_ATTR}]`

function groupKey(group) {
  const name = group?.querySelector('.portal-project-name')?.textContent?.trim() || ''
  const agent = group?.closest('[data-slot="agent-group"]')?.getAttribute('aria-label') || ''

  return `${agent}\u0000${name}`
}

function projectKey(chats) {
  return groupKey(chats.closest(PROJECT_GROUP_SELECTOR))
}

const SEARCH_INPUT = '.portal-sidebar-search input, .portal-sidebar-search-row input'
const filteredSidebars = new WeakSet()

function searchActive(sidebar) {
  const input = sidebar.querySelector(SEARCH_INPUT)
  const active = Boolean(input?.value?.trim())
  if (active) filteredSidebars.add(sidebar)
  else filteredSidebars.delete(sidebar)
  return active
}

function syncMoreButton(chats, list, hiddenCount, expanded) {
  let box = null

  for (const child of chats.children) {
    if (child.hasAttribute(MORE_ATTR)) {
      box = child

      break
    }
  }

  if (hiddenCount <= 0) {
    if (box) {
      box.remove()
    }

    return
  }

  if (!box) {
    box = document.createElement('div')
    box.className = 'portal-session-more-row'
    box.setAttribute(MORE_ATTR, '')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'portal-session-more'
    box.appendChild(button)
  }

  // Keep the fold row right below the list even after React inserts siblings.
  if (box.previousElementSibling !== list && list.parentElement === chats) {
    list.insertAdjacentElement('afterend', box)
  }

  const button = box.firstElementChild
  const text = expanded ? translate('less') : translate('more', hiddenCount)

  if (button.textContent !== text) {
    button.textContent = text
  }

  const aria = expanded ? 'true' : 'false'

  if (button.getAttribute('aria-expanded') !== aria) {
    button.setAttribute('aria-expanded', aria)
  }
}

function clearProject(chats) {
  for (const unit of chats.querySelectorAll(`[${HIDDEN_ATTR}]`)) {
    unit.removeAttribute(HIDDEN_ATTR)
  }

  for (const child of [...chats.children]) {
    if (child.hasAttribute(MORE_ATTR)) {
      child.remove()
    }
  }
}

function sweepProject(chats, prefs, blocked, memo) {
  const list = chats.querySelector('.portal-session-list')

  if (!list || blocked || list.querySelector('[data-slot="windowed-rows"]')) {
    clearProject(chats)

    return
  }

  const units = [...list.children].filter(child => child.matches(UNIT_SELECTOR))

  if (units.length === 0) {
    clearProject(chats)

    return
  }

  prefetchListUnits(list, memo)

  const key = projectKey(chats)
  const expanded = expandedProjects.has(key)
  const plan = planProjectRows(units.map(unit => readUnit(unit, memo)), prefs.limit)

  if (expanded && plan.hiddenCount === 0) {
    expandedProjects.delete(key)
  }

  const reveal = expandedProjects.has(key)

  units.forEach((unit, index) => {
    const fold = plan.hidden[index] && !reveal

    if (fold) {
      if (unit.getAttribute(HIDDEN_ATTR) !== 'true') {
        unit.setAttribute(HIDDEN_ATTR, 'true')
      }
    } else if (unit.hasAttribute(HIDDEN_ATTR)) {
      unit.removeAttribute(HIDDEN_ATTR)
    }
  })

  syncMoreButton(chats, list, plan.hiddenCount, reveal)
}

function sweep() {
  if (typeof document === 'undefined' || !document.body) {
    return
  }

  // Expire quiet latches here, not inside the per-sidebar paint: the
  // recheck timer armed at the end of this sweep must always find a due
  // deadline consumed, or it re-arms at 0 ms and spins (no sidebar is
  // mounted in some shells).
  expireIdleTurns(turnLatch, coreTurnSnapshot())

  const prefs = $prefs.get()
  // Keyed by agent + project name; pruned to what the sidebar currently shows so a
  // renamed/removed project does not leave its last aria-expanded entry forever.
  const seenProjects = new Set()

  for (const sidebar of document.querySelectorAll('.portal-sidebar')) {
    const blocked = searchActive(sidebar)
    const memo = createSweepMemo()
    // Snapshot running clip tweens before any DOM write dirties layout; the
    // retarget pass below reuses these effects (no post-write getAnimations()).
    const clipMotions = collectClipAnimations(sidebar)

    for (const chats of sidebar.querySelectorAll('.portal-project-chats')) {
      sweepProject(chats, prefs, blocked, memo)

      if (knownProjectChats.has(chats)) {
        continue
      }

      knownProjectChats.add(chats)

      if (blocked || !projectExpandAnimates(projectKey(chats), prefs)) {
        continue
      }

      const height = chats.scrollHeight

      if (height > 0) {
        startProjectMotion(chats, 0, height)
      }
    }

    // Remember each project row's open state for the next sweep: a chats node
    // that mounts while its project already reported open came from an
    // ancestor remount, not from the user expanding the project.
    for (const row of sidebar.querySelectorAll(PROJECT_ROW_SELECTOR)) {
      const group = row.closest(PROJECT_GROUP_SELECTOR)
      const key = group ? groupKey(group) : ''

      if (key) {
        seenProjects.add(key)
        projectOpenStates.set(key, row.getAttribute('aria-expanded') === 'true')
      }
    }

    sweepLiveMarks(sidebar, memo)
    sweepAgentArcs(sidebar, prefs)
    retargetCollectedClips(clipMotions, prefs)
  }

  for (const key of [...projectOpenStates.keys()]) {
    if (!seenProjects.has(key)) {
      projectOpenStates.delete(key)
    }
  }

  for (const key of [...expandedProjects]) {
    if (!seenProjects.has(key)) {
      expandedProjects.delete(key)
    }
  }

  armIdleRecheck()
}

// Idle close: the latch otherwise only closes on an event, so a turn whose
// close frame never arrived would paint 处理中 until the next reconnect. One
// timer wakes the sweep at the nearest deadline, where expireIdleTurns drops
// a quiet runtime core does not claim busy.
let idleRecheck = null
let idleRecheckDue = 0

function cancelIdleRecheck() {
  if (idleRecheck) {
    idleRecheck()
    idleRecheck = null
  }

  idleRecheckDue = 0
}

function armIdleRecheck() {
  const next = nextIdleDeadline(turnLatch)

  // Every sweep calls this: leave the armed timer alone while the nearest
  // deadline has not moved, instead of cancelling and re-arming it on every
  // throttled sidebar mutation.
  if (idleRecheck && next === idleRecheckDue) {
    return
  }

  cancelIdleRecheck()

  if (next === 0) {
    return
  }

  idleRecheckDue = next

  // The floor keeps a deadline that was somehow missed from re-arming at 0 ms;
  // the sweep it wakes expires the latch before re-arming.
  idleRecheck = scopedTimeout(() => {
    idleRecheck = null
    idleRecheckDue = 0
    sweep()
  }, Math.max(1000, next - Date.now()))
}

/**
 * Re-run the disclosure pass outside a sweep: a collapse click produces no
 * DOM mutation, so its height tween is only reachable in a microtask after
 * React's click commit.
 */
function syncClipDisclosures() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return
  }

  const prefs = $prefs.get()

  for (const sidebar of document.querySelectorAll('.portal-sidebar')) {
    retargetClipAnimations(sidebar, prefs)
  }
}

// ── settings page ────────────────────────────────────────────────────────

const MUTED = { color: 'var(--ui-text-tertiary)' }

function SettingsPage() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`${I18N_NS}.${key}`, ...args)
  const saved = useValue($prefs)
  const [draft, setDraft] = useState(saved)
  useEffect(() => {
    setDraft(saved)
  }, [saved])
  const set = key => event => setDraft(previous => ({ ...previous, [key]: event.target.value }))
  const numberField = (key, label, hint, min, max, step) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsx(Input, { type: 'number', min, max, step, value: draft[key], onChange: set(key) }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })
  const textField = (key, label, hint) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsx(Input, { type: 'text', value: draft[key], onChange: set(key) }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      numberField('limit', t('settings.limitLabel'), t('settings.limitHint'), LIMIT_MIN, LIMIT_MAX, 1),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.windowedHint') }),
      jsxs('label', {
        className: 'flex items-center gap-2',
        children: [
          jsx(Checkbox, {
            checked: Boolean(draft.hideLoadOlder),
            onCheckedChange: value => setDraft(previous => ({ ...previous, hideLoadOlder: value === true }))
          }),
          jsx('span', { className: 'text-xs font-medium', children: t('settings.hideLoadOlderLabel') })
        ]
      }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.hideLoadOlderHint') }),
      jsxs('label', {
        className: 'flex items-center gap-2',
        children: [
          jsx(Checkbox, {
            checked: Boolean(draft.agentArc),
            onCheckedChange: value => setDraft(previous => ({ ...previous, agentArc: value === true }))
          }),
          jsx('span', { className: 'text-xs font-medium', children: t('settings.agentArcLabel') })
        ]
      }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.agentArcHint') }),
      jsxs('label', {
        className: 'flex items-center gap-2',
        children: [
          jsx(Checkbox, {
            checked: Boolean(draft.projectAnim),
            onCheckedChange: value => setDraft(previous => ({ ...previous, projectAnim: value === true }))
          }),
          jsx('span', { className: 'text-xs font-medium', children: t('settings.projectAnimLabel') })
        ]
      }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.projectAnimHint') }),
      textField('agentExpandEase', t('settings.agentExpandEaseLabel'), t('settings.agentExpandEaseHint')),
      textField('agentCollapseEase', t('settings.agentCollapseEaseLabel'), t('settings.agentCollapseEaseHint')),
      jsxs('div', {
        className: 'flex gap-2 pt-1',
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

// ── register ─────────────────────────────────────────────────────────────

export default {
  id: ID,
  name: 'Sidebar toolkit',
  description: 'Sidebar fixes: Agent card outline (brand outline expanded, card token collapsed), running-agent arc, folded project chats, expand / collapse animation, mouse-click-safe roll-up — knobs on the Veneer settings page.',
  messages: MESSAGES,
  settings: SettingsPage,
  register(ctx) {
    ctxRef = ctx
    store = ctx.storage
    let disposed = false

    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    $prefs.set(readPrefs())

    if (typeof document === 'undefined') {
      return
    }

    // One element id, content rewritten on every register(): a hot reload
    // replaces the rule set in place instead of stacking a second <style>.
    let style = document.getElementById(STYLE_ID)

    if (!style) {
      style = document.createElement('style')
      style.id = STYLE_ID
      document.head.appendChild(style)
    }

    // Chats already on screen must not replay their entrance tween on load or
    // hot reload; only nodes first seen by a later sweep animate. Seeded
    // before the prefs subscription, whose first call runs the sweep now.
    for (const chats of document.querySelectorAll('.portal-project-chats')) {
      knownProjectChats.add(chats)
    }

    const sweeper = createSweeper(
      sweep,
      () => Date.now(),
      (fn, ms) => scopedTimeout(fn, ms),
      SWEEP_THROTTLE_MS
    )
    // Each store's subscribe() immediately reports its current value. Seed
    // the sidebar once after registration, including the throttle timestamp.
    let initializing = true
    const schedule = () => {
      if (!initializing) {
        sweeper.schedule()
      }
    }
    const unsubscribe = $prefs.subscribe(() => {
      style.textContent = buildCss($prefs.get())

      if (!initializing) {
        sweeper.flush()
      }
    })

    const onMutations = records => {
      // The shared observer already discarded text replacements, including
      // timers in the sidebar. Only structural changes must flush before paint.
      let changed = false
      for (const record of records) {
        if (!touchesSidebar(record) || !isForeignRecord(record)) {
          continue
        }

        // One mounted node already requires a full sweep before paint.
        if (record.type === 'childList') {
          sweeper.flush()
          return
        }

        changed = true
      }

      if (changed) {
        schedule()
      }
    }

    // One observer on <body>: the sidebar may mount late or be replaced when
    // the shell switches, so a root swap would have to be re-discovered. The
    // record filter drops every mutation outside `.portal-sidebar`, so the
    // transcript streaming in the main pane never schedules a sweep.
    const sidebarWatch = {
      subtree: true,
      childList: true,
      elementsOnly: true,
      attributes: true,
      attributeFilter: ['aria-current', 'data-state', 'data-working', 'data-provisional', 'data-open', 'data-session-key']
    }
    const observer =
      typeof ctx.observeMutations === 'function'
        ? { disconnect: ctx.observeMutations(onMutations, sidebarWatch) }
        : new MutationObserver(onMutations)

    if (typeof observer.observe === 'function') {
      observer.observe(document.body, sidebarWatch)
    }

    const onClick = event => {
      const origin = event.target instanceof Element ? event.target : null

      // Any click inside the sidebar may have toggled a disclosure (the Agent
      // card's collapse tween has no DOM mutation to sweep on). React commits
      // the state synchronously in this click, so a microtask sees the tween
      // and re-applies the user's easing curve before the first frame paints.
      if (origin && origin.closest('.portal-sidebar')) {
        const sync = () => {
          if (!disposed) {
            syncClipDisclosures()
          }
        }

        if (typeof queueMicrotask === 'function') {
          queueMicrotask(sync)
        } else {
          Promise.resolve().then(sync)
        }
      }

      const target = origin ? origin.closest(`${MORE_SELECTOR} button`) : null

      if (!target) {
        return
      }

      const box = target.closest(MORE_SELECTOR)
      // A project name may have changed via a text-only update since the
      // last structural sweep. Resolve it when the button is actually used.
      const key = box ? projectKey(box) : ''

      if (!box || !key) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      if (target.getAttribute('aria-expanded') === 'true') {
        expandedProjects.delete(key)
      } else {
        expandedProjects.add(key)
      }

      sweeper.flush()
    }

    // Project collapse: core unmounts a project's chats on the row's click, so
    // the exit tween runs first and the click is replayed to core afterwards.
    // Document capture runs before React's root listener, which is what lets
    // the click be held; the replay sets `suppressProjectClick` to pass through.
    let suppressProjectClick = false

    const onProjectClickCapture = event => {
      if (disposed || suppressProjectClick || event.defaultPrevented) {
        return
      }

      const prefs = $prefs.get()

      if (
        !prefs.projectAnim ||
        reducedMotion() ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return
      }

      const hit = projectCollapseTarget(event)

      if (!hit) {
        return
      }

      const { row, chats } = hit
      const close = () => {
        if (!disposed && row.isConnected && chats.isConnected && row.getAttribute('aria-expanded') === 'true') {
          suppressProjectClick = true

          try {
            row.click()
          } finally {
            suppressProjectClick = false
          }
        }
      }

      if (toggleProjectMotion(chats, close)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const listen = (target, type, listener, options) => {
      if (typeof ctx.addEventListener === 'function') {
        return ctx.addEventListener(target, type, listener, options)
      }

      target.addEventListener(type, listener, options)

      return () => target.removeEventListener(type, listener, options)
    }

    const disposers = [
      listen(document, 'input', event => {
        // A filter can change without adding or removing any rows.
        const input = event.target
        if (!input?.matches?.(SEARCH_INPUT)) return
        const sidebar = input.closest('.portal-sidebar')
        if (sidebar && filteredSidebars.has(sidebar) !== Boolean(input.value.trim())) {
          schedule()
        }
      }, true),
      listen(document, 'click', onClick),
      listen(document, 'click', onProjectClickCapture, true),
      observer,
      () => sweeper.cancel()
    ]

    // Live-turn latch: gateway events open/close turns; core's busy atoms and
    // focus pair are consulted on every sweep and their changes schedule one.
    if (typeof ctx.onEvent === 'function') {
      const types = [...new Set([...TURN_ACTIVITY_EVENTS, ...CLOSE_EVENT_TYPES, 'session.info', 'gateway.ready'])]

      for (const type of types) {
        const off = ctx.onEvent(type, event => {
          if (applyTurnEvent(event, turnLatch)) {
            schedule()
          }
        })

        if (typeof off === 'function') {
          disposers.push(off)
        }
      }
    }

    const liveStores = [
      host && host.state && host.state.busy,
      host && host.state && host.state.busyBySession,
      host && host.state && host.state.focusedSessionId,
      host && host.state && host.state.focusedStoredSessionId
    ].filter(store => store && typeof store.subscribe === 'function')

    const offLiveStores = liveStores.map(store => store.subscribe(() => schedule()))

    disposers.push(() => {
      for (const off of offLiveStores) {
        off()
      }
    })

    if (ctx.i18n && typeof ctx.i18n.onLocaleChange === 'function') {
      disposers.push(ctx.i18n.onLocaleChange(() => schedule()))
    }

    initializing = false
    sweeper.flush()

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        disposed = true

        if (ctxRef === ctx) {
          ctxRef = null
        }

        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        unsubscribe()
        disposers.forEach(dispose => {
          try {
            if (typeof dispose === 'function') {
              dispose()
            } else if (dispose && typeof dispose.disconnect === 'function') {
              dispose.disconnect()
            }
          } catch (error) {
            // best-effort teardown
          }
        })

        for (const unit of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) {
          unit.removeAttribute(HIDDEN_ATTR)
        }

        for (const el of document.querySelectorAll(`[${LIVE_ATTR}], [${LIVE_LABEL_ATTR}]`)) {
          el.removeAttribute(LIVE_ATTR)
          el.removeAttribute(LIVE_LABEL_ATTR)
        }

        for (const el of document.querySelectorAll(`[${AGENT_ARC_ATTR}]`)) {
          el.remove()
        }

        turnLatch.live.clear()
        turnLatch.storedByRuntime.clear()
        turnLatch.spared.clear()
        storedIdCache.clear()
        cancelIdleRecheck()

        for (const entry of projectMotions.values()) {
          try {
            entry.cancel()
          } catch (error) {
            // best-effort teardown
          }
        }

        projectMotions.clear()
        knownProjectChats = new WeakSet()
        projectOpenStates.clear()
        expandedProjects.clear()

        for (const box of document.querySelectorAll(MORE_SELECTOR)) {
          box.remove()
        }

        style.remove()
      })
    }
  }
}

/** True when a mutation record belongs to the Portal sidebar (or mounts it). */
function touchesSidebar(record) {
  const target = record.target.nodeType === 1 ? record.target : record.target.parentElement

  if (target && target.closest && target.closest('.portal-sidebar')) {
    return true
  }

  // Anything the record's target is not already inside can only bring the
  // sidebar in by MOUNTING it. Removed nodes are never walked: a chat switch
  // detaches the whole transcript subtree (thousands of nodes) in one commit,
  // and `querySelector` over each removed node froze that click frame.
  for (const node of record.addedNodes) {
    if (node.nodeType !== 1) {
      continue
    }

    if (node.matches('.portal-sidebar')) {
      return true
    }

    // A leaf cannot contain the sidebar: only a subtree with children pays the query.
    if (node.childElementCount !== 0 && node.querySelector('.portal-sidebar')) {
      return true
    }
  }

  return false
}

/** A mutation record that came from the app, not from this plugin's own marks. */
function isForeignRecord(record) {
  if (record.type === 'attributes') {
    return !(record.attributeName || '').startsWith('data-stk')
  }

  const inOurs = node =>
    node.nodeType === 1
      ? node.matches(OUR_NODE_SELECTOR) || Boolean(node.closest && node.closest(OUR_NODE_SELECTOR))
      : Boolean(node.parentElement && node.parentElement.closest && node.parentElement.closest(OUR_NODE_SELECTOR))

  const target = record.target.nodeType === 1 ? record.target : record.target.parentElement

  if (target && target.closest && target.closest(OUR_NODE_SELECTOR)) {
    return false
  }

  for (const node of [...record.addedNodes, ...record.removedNodes]) {
    if (!inOurs(node)) {
      return true
    }
  }

  return false
}
