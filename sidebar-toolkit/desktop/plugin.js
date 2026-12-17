/**
 * sidebar-toolkit — fixes and enhancements for the conversation (Sessions)
 * sidebar of the Hermes desktop app.
 *
 * 1. Agent-card outline fix: the Portal sidebar's agent card keeps a
 *    brand-coloured outline it should not wear.
 *  - Expanding a card replays a redraw that starts at opacity .6, fades to 0
 *    over 90ms and draws again — hiding the collapsed outline exposed that
 *    first frame as a visible flash.
 *  - An agent with no projects / chats is not foldable, so it has no
 *    `.portal-agent-collapse` button and stays `open` (default true): core's
 *    `useAgentOutline(open, deviceOpen)` draws its SVG outline on mount and
 *    nothing ever hides it, leaving a permanent border.
 *
 * The SDK has no slot for the agent card's chrome, so this is a stylesheet
 * job: hide the SVG outline (`.portal-agent-outline`) outright, and paint the
 * expanded card's 1px brand outline with the card's own `outline` property —
 * only when the card's disclosure button reports `aria-expanded="true"`.
 * Core's `[data-outline-visible]` rule keeps the card `outline-color`
 * transparent everywhere else, so:
 *   - expanded cards show the brand outline, statically (no redraw, no flash);
 *   - collapsed cards show none;
 *   - non-foldable cards (no button) show none — the permanent-border case.
 *
 * 2. Project chat fold: inside each Agent card, every project shows at most
 *    `limit` (default 5) chats by display order; rows past that position fold
 *    (idle ones — no time window). Running chats, the selected chat and unsent
 *    drafts never fold, and keep their display position, so selecting a chat
 *    inside the first `limit` never shifts the fold boundary; an active row
 *    past the limit is shown on top of the `limit`. A `Show more (N)` row
 *    after the project's chats reveals the folded ones, `Show less` folds
 *    them again. The number lives in Settings ▸ Plugins ▸ Sidebar toolkit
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
 * Plain ESM, loaded uncompiled. No bare imports beyond `@hermes/plugin-sdk`,
 * `react` and `react/jsx-runtime`.
 */

import { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, Button, host, Input, usePluginI18n, useValue } from '@hermes/plugin-sdk'

const ID = 'sidebar-toolkit'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'sidebar-toolkit-css'

/**
 * Portal shell only: an agent card is `[data-slot='agent-heading']` inside
 * `.portal-sidebar`; its disclosure button is `.portal-agent-collapse` with
 * `aria-expanded` mirroring the card's open state. Core's SVG stroke is always
 * hidden; the card's own 1px outline paints the expanded state.
 */
const CSS = `.portal-sidebar [data-slot='agent-heading'] .portal-agent-outline {
  display: none;
}
.portal-sidebar [data-slot='agent-heading'][data-outline-visible]:has(.portal-agent-collapse[aria-expanded='true']) {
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
}`

// ── i18n ─────────────────────────────────────────────────────────────────

const MESSAGES = {
  zh: {
    settings: {
      intro: '按配置（profile）保存，保存后立即生效。控制每个 Agent 下每个项目直接显示多少个较早的对话。',
      limitLabel: '最多显示（对话数）',
      limitHint: '每个项目按显示顺序直接显示前 N 个对话（默认 5）；排在其后的运行中、当前选中和未发送的对话仍会显示。',
      windowedHint: '加载超过 60 条对话的项目（虚拟列表）暂不折叠，保持原样显示。'
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' },
    more: n => `显示更多 (${n})`,
    less: '收起'
  },
  en: {
    settings: {
      intro: 'Saved per profile and applied immediately. Controls how many older chats each project under an agent shows directly.',
      limitLabel: 'Show at most (chats)',
      limitHint: 'How many chats a project shows directly by display order; default 5. Running, selected and unsent chats past that position still show.',
      windowedHint: 'Projects with more than 60 loaded chats (windowed list) are left unfolded.'
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' },
    more: n => `Show more (${n})`,
    less: 'Show less'
  }
}

let i18nRef = null

const FALLBACK_STRINGS = {
  more: n => `显示更多 (${n})`,
  less: '收起'
}

/** Static DOM copy (the fold row) has no React hook: use the module translator. */
function translate(key, ...args) {
  const runtime = i18nRef

  if (runtime && typeof runtime.t === 'function') {
    try {
      const out = runtime.t(key, ...args)

      if (typeof out === 'string' && out && out !== key) {
        return out
      }
    } catch (error) {
      // fall through to the built-in copy
    }
  }

  const fallback = FALLBACK_STRINGS[key]

  return typeof fallback === 'function' ? fallback(...args) : fallback || key
}

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Read through a COERCING reader: a hand-edited record must not poison the
// sweep. The field clamps to its range on read and on write.

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = { limit: 5 }
const LIMIT_MIN = 1
const LIMIT_MAX = 50

function clampLimit(value) {
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, n)) : PREF_DEFAULTS.limit
}

let store = null

function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // A record saved by the hours-era builds still carries `hours`; only `limit`
  // is read now, and savePrefs rewrites the record without it.

  return { limit: clampLimit(source.limit) }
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
const PROJECT_ATTR = 'data-stk-project'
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

function retargetClipAnimations(sidebar) {
  if (typeof sidebar.querySelectorAll !== 'function') {
    return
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

      const next = retargetHeightFrames(effect.getKeyframes(), clip.scrollHeight)

      if (next) {
        effect.setKeyframes(next)
      }
    }
  }
}

function unitRow(unit) {
  if (!unit.classList.contains('portal-session-cluster')) {
    return unit
  }

  return unit.querySelector('.portal-session-item:not([data-branch-row])') || unit
}

function readUnit(unit) {
  const row = unitRow(unit)
  let live = row.hasAttribute('data-working') || unit.hasAttribute('data-working')

  if (!live) {
    for (const mark of unit.querySelectorAll('[data-slot="session-status"]')) {
      if (LIVE_STATES.has(mark.getAttribute('data-state') || '')) {
        live = true

        break
      }
    }
  }

  const selected = Boolean(unit.querySelector('[aria-current="page"]'))
  const provisional =
    row.hasAttribute('data-provisional') ||
    Boolean(unit.querySelector('[data-provisional="true"], [data-slot="portal-project-draft-chat"]'))

  return { live, provisional, selected }
}

function projectKey(chats) {
  const group = chats.closest('[data-slot="portal-project-group"]')
  const name = group?.querySelector('.portal-project-name')?.textContent?.trim() || ''
  const agent = group?.closest('[data-slot="agent-group"]')?.getAttribute('aria-label') || ''

  return `${agent}\u0000${name}`
}

function searchActive(sidebar) {
  const input = sidebar.querySelector('.portal-sidebar-search input, .portal-sidebar-search-row input')

  return Boolean(input && input.value && input.value.trim())
}

function syncMoreButton(chats, list, key, hiddenCount, expanded) {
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

  if (box.getAttribute(PROJECT_ATTR) !== key) {
    box.setAttribute(PROJECT_ATTR, key)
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

function sweepProject(chats, prefs, blocked) {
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

  const key = projectKey(chats)
  const expanded = expandedProjects.has(key)
  const plan = planProjectRows(units.map(readUnit), prefs.limit)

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

  syncMoreButton(chats, list, key, plan.hiddenCount, reveal)
}

function sweep() {
  if (typeof document === 'undefined' || !document.body) {
    return
  }

  const prefs = $prefs.get()

  for (const sidebar of document.querySelectorAll('.portal-sidebar')) {
    const blocked = searchActive(sidebar)

    for (const chats of sidebar.querySelectorAll('.portal-project-chats')) {
      sweepProject(chats, prefs, blocked)
    }

    retargetClipAnimations(sidebar)
  }
}

// ── settings page ────────────────────────────────────────────────────────

const MUTED = { color: 'var(--ui-text-tertiary)' }

function SettingsPage() {
  const t = usePluginI18n(ID)
  const saved = useValue($prefs)
  const [draft, setDraft] = useState(saved)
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

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      numberField('limit', t('settings.limitLabel'), t('settings.limitHint'), LIMIT_MIN, LIMIT_MAX, 1),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.windowedHint') }),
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
  register(ctx) {
    ctxRef = ctx
    store = ctx.storage

    if (ctx.i18n && typeof ctx.i18n.register === 'function') {
      ctx.i18n.register(MESSAGES)
      i18nRef = ctx.i18n
    }

    $prefs.set(readPrefs())

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs',
        title: 'Sidebar toolkit',
        icon: 'list-tree',
        order: 71,
        render: () => jsx(SettingsPage, {})
      })
    }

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

    style.textContent = CSS

    const scopedTimeout = (fn, ms) => {
      const owner = ctxRef

      if (owner && typeof owner.setTimeout === 'function') {
        return owner.setTimeout(fn, ms)
      }

      const id = setTimeout(fn, ms)

      return () => clearTimeout(id)
    }

    const sweeper = createSweeper(
      sweep,
      () => Date.now(),
      (fn, ms) => scopedTimeout(fn, ms),
      SWEEP_THROTTLE_MS
    )
    const schedule = () => sweeper.schedule()

    const unsubscribe = $prefs.subscribe(() => sweep())

    const observer = new MutationObserver(records => {
      const foreign = records.filter(record => isForeignRecord(record) && touchesSidebar(record))

      if (foreign.length === 0) {
        return
      }

      // Mounted nodes never carry our marks, so a childList batch (project or
      // agent expand, a refetch) must fold before paint — never wait out the
      // throttle window. Attribute-only changes (status, selection) can coalesce.
      if (foreign.some(record => record.type === 'childList')) {
        sweeper.flush()

        return
      }

      schedule()
    })

    // One observer on <body>: the sidebar may mount late or be replaced when
    // the shell switches, so a root swap would have to be re-discovered. The
    // record filter drops every mutation outside `.portal-sidebar`, so the
    // transcript streaming in the main pane never schedules a sweep.
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-current', 'data-state', 'data-working', 'data-provisional', 'data-open']
    })

    const onClick = event => {
      const target = event.target instanceof Element ? event.target.closest(`${MORE_SELECTOR} button`) : null

      if (!target) {
        return
      }

      const box = target.closest(MORE_SELECTOR)
      const key = box ? box.getAttribute(PROJECT_ATTR) : ''

      if (!box || !key) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      if (expandedProjects.has(key)) {
        expandedProjects.delete(key)
      } else {
        expandedProjects.add(key)
      }

      sweep()
    }

    const listen = (target, type, listener) => {
      if (typeof ctx.addEventListener === 'function') {
        return ctx.addEventListener(target, type, listener)
      }

      target.addEventListener(type, listener)

      return () => target.removeEventListener(type, listener)
    }

    const disposers = [
      listen(document, 'click', onClick),
      observer,
      () => sweeper.cancel()
    ]

    if (ctx.i18n && typeof ctx.i18n.onLocaleChange === 'function') {
      disposers.push(ctx.i18n.onLocaleChange(() => schedule()))
    }

    sweep()

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        if (ctxRef === ctx) {
          ctxRef = null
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

    if (node.matches('.portal-sidebar') || (node.querySelector && node.querySelector('.portal-sidebar'))) {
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
      ? node.matches(MORE_SELECTOR) || Boolean(node.closest && node.closest(MORE_SELECTOR))
      : Boolean(node.parentElement && node.parentElement.closest && node.parentElement.closest(MORE_SELECTOR))

  const target = record.target.nodeType === 1 ? record.target : record.target.parentElement

  if (target && target.closest && target.closest(MORE_SELECTOR)) {
    return false
  }

  for (const node of [...record.addedNodes, ...record.removedNodes]) {
    if (!inOurs(node)) {
      return true
    }
  }

  return false
}
