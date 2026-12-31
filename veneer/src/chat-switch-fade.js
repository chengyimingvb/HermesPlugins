/**
 * chat-switch-fade — fade the transcript in when switching conversations.
 *
 * Core marks the chat surface with `data-session-switching` while it places a
 * switched transcript: from the load frame until the rows are on screen and the
 * restored scroll position has settled (components/assistant-ui/thread/
 * session-switching.ts — "the supported hook for styling a chat switch").
 * Portal CSS only HIDES the viewport for that window (redesign.css) and the new
 * transcript snaps in on release; the classic shell does not mask at all.
 *
 * This plugin lets the same window hold the transcript blank and animates the
 * release: opacity 0 -> 1 with a translate rise, both driven by preferences
 * (knobs on the Veneer settings page, per profile via ctx.storage):
 *   durationMs   220   0–1000  0 = off (returns the stock snap, no rules injected)
 *   translatePx    0   -24–24  positive rises from below, negative sinks from above, 0 = pure fade
 *   easing  ease-out   snap (cubic-bezier(.16,1,.3,1)) | ease-out | ease | linear
 * While the marker is set the transition is OFF, so the hide is instant (as
 * stock) and the fade always plays from 0 no matter how short the hold was (a
 * switch can settle in a few frames). The portal's `visibility: hidden` needs
 * no override — it flips back to visible on release while opacity is still 0,
 * so the fade starts from a blank column. The transcript spinner is a sibling
 * of the viewport and stays visible.
 *
 * No core edit. Disable the plugin to restore the stock snap.
 *
 * Plain ESM; only react / react/jsx-runtime / @hermes/plugin-sdk resolve.
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import {
  atom,
  Button,
  host,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  usePluginI18n,
  useValue
} from '@hermes/plugin-sdk'

const ID = 'chat-switch-fade'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'fade'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'chat-switch-fade-css'

/** Portal shell only: the classic shell has no mask and keeps its stock behaviour. */
const PORTAL = ":root[data-shell='portal'] "

/** The transcript scroller, excluding the HUD band (core excludes it too). */
const VIEWPORT = `${PORTAL}[data-chat-surface] [data-slot='aui_thread-viewport']:not([data-hud-shell] *)`

/**
 * Stamped on a surface whose switch lands on a new-chat draft (route `/`).
 * A draft has no transcript to fade in: holding it blank and then fading it in
 * only makes the New chat click read slower. The stamp keeps the hold/fade rule
 * off that surface; it is set the frame the route becomes a draft, so nothing
 * is ever hidden for it.
 */
const SKIP_ATTR = 'data-csf-skip'
const SWITCHING = `${PORTAL}[data-chat-surface][data-session-switching]:not([${SKIP_ATTR}]) [data-slot='aui_thread-viewport']:not([data-hud-shell] *)`

/**
 * The stamped draft surface itself: the core's portal mask must skip it too.
 * The portal scope + the skip attribute make this (0,7,0), out-ranking core's
 * portal mask rule (0,6,0) without !important.
 */
const SKIPPED = `${PORTAL}[data-chat-surface][data-session-switching][${SKIP_ATTR}] [data-slot='aui_thread-viewport']:not([data-hud-shell] *)`

// ── i18n ─────────────────────────────────────────────────────────────────
// Strings live in this plugin's own bundles; the app's active locale picks one.

const MESSAGES = {
  zh: {
    settings: {
      intro: '按配置（profile）保存，保存后立即生效；恢复默认可随时退回。',
      durationLabel: '淡入时长（ms）',
      durationHint: '0–1000；0 = 关闭淡入，退回原生的直接切换。',
      offsetLabel: '起始位移（px）',
      offsetHint: '−24–24；正数从下方上浮，负数从上方下沉，0 = 只淡入不动。',
      easingLabel: '缓动曲线',
      easingHint: '淡入从 0 到 1 的速度曲线；snap 起手最快（与气泡出现动画同曲线），ease-out 先快后慢，linear 匀速。',
      reducedMotionHint: '系统开启「减少动效」时始终不加过渡，不受以上设置影响。',
      easing: {
        snap: 'snap（起手最快，平滑吸附）',
        'ease-out': 'ease-out（先快后慢）',
        ease: 'ease（缓起缓收）',
        linear: 'linear（匀速）'
      }
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    settings: {
      intro: 'Saved per profile and applied immediately; Reset restores the defaults.',
      durationLabel: 'Fade duration (ms)',
      durationHint: '0–1000; 0 turns the fade off and restores the stock snap.',
      offsetLabel: 'Start offset (px)',
      offsetHint: '−24–24; positive rises from below, negative sinks from above, 0 = pure fade.',
      easingLabel: 'Easing curve',
      easingHint: 'How the fade goes 0 → 1; snap starts fastest (the bubble entry curve), ease-out starts fast, linear is constant.',
      reducedMotionHint: 'Reduced motion always disables the transition, whatever is set above.',
      easing: {
        snap: 'snap (fastest start, settles in)',
        'ease-out': 'ease-out (fast start)',
        ease: 'ease (slow start and finish)',
        linear: 'linear (constant)'
      }
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' }
  }
}

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Read through a COERCING reader: a hand-edited or half-written record must
// not poison the stylesheet. Read and write both clamp to range.

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = { durationMs: 220, translatePx: 0, easing: 'ease-out' }
const DURATION_MAX_MS = 1000
const OFFSET_MAX_PX = 24
const EASINGS = ['snap', 'ease-out', 'ease', 'linear']
/** CSS timing for each option: `snap` matches the bubble entry curve (fast start, settles in). */
const EASING_CSS = {
  snap: 'cubic-bezier(0.16, 1, 0.3, 1)',
  'ease-out': 'ease-out',
  ease: 'ease',
  linear: 'linear'
}

function clampInt(value, min, max, fallback) {
  // '' / null / false are not "0": Number() turns them into a finite zero, so a
  // cleared input would silently persist 0 instead of falling back to the default.
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

const clampDuration = value => clampInt(value, 0, DURATION_MAX_MS, PREF_DEFAULTS.durationMs)
const clampOffset = value => clampInt(value, -OFFSET_MAX_PX, OFFSET_MAX_PX, PREF_DEFAULTS.translatePx)
const normalizeEasing = value => (EASINGS.includes(value) ? value : PREF_DEFAULTS.easing)

let store = null

function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}

  return {
    durationMs: clampDuration(source.durationMs),
    translatePx: clampOffset(source.translatePx),
    easing: normalizeEasing(source.easing)
  }
}

function readPrefs() {
  let raw = {}

  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (error) {
    console.warn('[chat-switch-fade] prefs', error instanceof Error ? error.message : error)
  }

  return readPrefsFrom(raw)
}

/** Persist, normalised on the way IN as well as on the way out. Merges over the
 *  STORED record (not the atom snapshot) so a caller that saves one field never
 *  wipes another. */
function savePrefs(next) {
  const patch = next && typeof next === 'object' ? next : {}
  const clean = readPrefsFrom({ ...readPrefs(), ...patch })

  try {
    if (store) {
      store.set(PREF_KEY, clean)
    }
  } catch (error) {
    console.warn('[chat-switch-fade] prefs save', error instanceof Error ? error.message : error)
  }

  // The atom is what the running instance reads (the stylesheet subscription
  // and the settings page), so a saved record has to land in it too.
  $prefs.set(clean)

  return clean
}

const $prefs = atom(PREF_DEFAULTS)

const prefs = () => $prefs.get()

/**
 * The stylesheet for one preference record. durationMs = 0 returns '' — the
 * plugin injects no rules and the app behaves exactly as stock.
 */
function buildCss(p) {
  const duration = clampDuration(p && p.durationMs)
  const offset = clampOffset(p && p.translatePx)
  const easing = EASING_CSS[normalizeEasing(p && p.easing)]

  if (duration === 0) {
    return ''
  }

  const motion =
    offset === 0
      ? `opacity ${duration}ms ${easing}`
      : `opacity ${duration}ms ${easing}, translate ${duration}ms ${easing}`

  const lines = [
    '/* the release of a chat switch: the transcript was blank, fade it in */',
    `${VIEWPORT} {`,
    `  transition: ${motion};`,
    '}',
    '/* held only while core is placing the transcript — no transition here, so the hide is instant',
    '   and the fade starts at 0 on release however short the hold was */',
    `${SWITCHING} {`,
    '  transition: none;',
    '  opacity: 0;'
  ]

  if (offset !== 0) {
    lines.push(`  translate: 0 ${offset}px;`)
  }

  lines.push(
    '}',
    '/* the stamped new-chat draft is not a switch: the core portal mask skips it too */',
    `${SKIPPED} {`,
    '  visibility: visible;',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    `  ${VIEWPORT} {`,
    '    transition: none;',
    '  }',
    '}'
  )

  return lines.join('\n')
}

// ── settings page ─────────────────────────────────────────────────────────
// A local draft that is written on Save, not per keystroke: a half-typed number
// would otherwise land in the live stylesheet on every character.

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

  const numberField = (key, label, hint, min, max) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsx(Input, { type: 'number', min, max, step: 1, value: draft[key], onChange: set(key) }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      numberField(
        'durationMs',
        t('settings.durationLabel'),
        t('settings.durationHint'),
        0,
        DURATION_MAX_MS
      ),
      numberField(
        'translatePx',
        t('settings.offsetLabel'),
        t('settings.offsetHint'),
        -OFFSET_MAX_PX,
        OFFSET_MAX_PX
      ),
      jsxs('label', {
        className: 'flex flex-col gap-1',
        children: [
          jsx('span', { className: 'text-xs font-medium', children: t('settings.easingLabel') }),
          jsxs(Select, {
            value: normalizeEasing(draft.easing),
            onValueChange: value => setDraft(previous => ({ ...previous, easing: value })),
            children: [
              jsx(SelectTrigger, { style: { width: '14rem' }, children: jsx(SelectValue, {}) }),
              jsx(SelectContent, {
                children: EASINGS.map(option =>
                  jsx(SelectItem, { value: option, children: t(`settings.easing.${option}`) }, option)
                )
              })
            ]
          }),
          jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.easingHint') })
        ]
      }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.reducedMotionHint') }),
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

// ── new-chat skip ─────────────────────────────────────────────────────────
// The core marks a chat switch from the frame it clears the old session, which
// on a New chat click is a frame BEFORE React commits the `/` route (HashRouter
// navigates in a transition; the hash itself is written first). That marker is
// what used to hide the landing and fade it in. Stamp the surface for a draft
// route so the hold/fade rule skips it.

/** The route core keeps a new-chat draft on (`NEW_CHAT_ROUTE = '/'`). */
function onNewChatRoute() {
  if (typeof window === 'undefined' || !window.location) {
    return false
  }

  const { hash, pathname } = window.location
  const raw = hash && hash !== '#' ? hash.replace(/^#/, '') : pathname || ''
  const path = (raw.split(/[?#]/)[0] || '/').replace(/\/+$/, '') || '/'

  return path === '/'
}

function syncSkipStamp(surface, draft) {
  if (!surface || surface.nodeType !== 1 || typeof surface.hasAttribute !== 'function') {
    return false
  }

  const switching = surface.isConnected !== false && surface.hasAttribute('data-session-switching')
  const stamped = surface.hasAttribute(SKIP_ATTR)
  const skip = switching && (draft ?? onNewChatRoute())

  if (skip && !stamped) {
    surface.setAttribute(SKIP_ATTR, '')
  } else if (!skip && stamped) {
    surface.removeAttribute(SKIP_ATTR)
  }
  return switching
}

export default {
  id: ID,
  name: 'Chat switch fade',
  description: 'Fades (and optionally lifts) the transcript in when switching conversations instead of snapping it — knobs on the Veneer settings page.',
  messages: MESSAGES,
  settings: SettingsPage,
  register(ctx) {
    store = ctx.storage
    $prefs.set(readPrefs())

    if (typeof document === 'undefined') {
      return
    }

    // One element id, content rewritten on every register() and every save: a
    // hot reload replaces the rule set in place instead of stacking a second
    // <style>.
    let style = document.getElementById(STYLE_ID)

    if (!style) {
      style = document.createElement('style')
      style.id = STYLE_ID
      document.head.appendChild(style)
    }

    // Stamp/unstamp a surface the frame the core arms or clears its switch
    // marker. The observer callback is a microtask of that same commit, so the
    // stamp lands before the frame paints and a draft is never hidden.
    //
    // A navigation through history.pushState (HashRouter) fires no event, so a
    // marker armed on a session route outlives the move to the draft: click
    // New chat while the previous switch still holds the marker and the stamp
    // missed its only chance. While any surface carries the marker, re-check
    // the route once per frame — the core releases it within 500ms, so the
    // loop is short and ends by itself.
    let observer = null
    let frame = 0
    let watching = false
    let started = false
    const canQuery = typeof document.querySelectorAll === 'function'
    const canFrame = typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function'
    // Keep only switching surfaces. Querying the entire transcript on every
    // animation frame competes with the host restoring the scroll position.
    const marked = new Set()
    const track = surface => {
      if (syncSkipStamp(surface)) {
        marked.add(surface)
      } else {
        marked.delete(surface)
      }
    }

    const watchRoute = () => {
      if (frame || !marked.size || !canFrame) {
        return
      }

      const tick = () => {
        frame = 0
        const draft = onNewChatRoute()
        for (const surface of marked) {
          if (!syncSkipStamp(surface, draft)) {
            marked.delete(surface)
          }
        }

        if (marked.size) {
          frame = requestAnimationFrame(tick)
        }
      }

      frame = requestAnimationFrame(tick)
    }

    const fadeWatch = {
      subtree: true,
      childList: true,
      elementsOnly: true,
      attributes: true,
      attributeFilter: ['data-session-switching']
    }
    const startWatching = () => {
      if (watching) {
        return
      }

      started = true

      if (canQuery) {
        if (!observer) {
          const onMutations = records => {
            for (const record of records) {
              // A pane can arrive with the marker already set. Look only in
              // newly mounted subtrees outside existing chat surfaces.
              if (record.type === 'childList') {
                if (record.target?.closest?.('[data-chat-surface]')) continue
                for (const node of record.addedNodes) {
                  if (node.nodeType !== 1 || node.isConnected === false) continue
                  if (node.matches?.('[data-chat-surface][data-session-switching]')) {
                    track(node)
                  } else if (node.childElementCount) {
                    for (const surface of node.querySelectorAll('[data-chat-surface][data-session-switching]')) {
                      track(surface)
                    }
                  }
                }
                continue
              }
              if (record.attributeName !== 'data-session-switching') {
                continue
              }

              track(record.target)
            }
            watchRoute()
          }

          if (typeof ctx.observeMutations === 'function') {
            observer = { disconnect: ctx.observeMutations(onMutations, fadeWatch) }
          } else if (typeof MutationObserver === 'function') {
            observer = new MutationObserver(onMutations)
            observer.observe(document.documentElement || document.body, fadeWatch)
          }
        } else if (typeof observer.observe === 'function') {
          observer.observe(document.documentElement || document.body, fadeWatch)
        }
      }

      watching = true

      if (canQuery) {
        for (const surface of document.querySelectorAll('[data-chat-surface]')) {
          track(surface)
        }
      }

      watchRoute()
    }

    const stopWatching = () => {
      watching = false
      observer?.disconnect()
      marked.clear()

      // A native observer can be observed again; a hub handle cannot, so drop it.
      if (!observer || typeof observer.observe !== 'function') {
        observer = null
      }

      if (frame && canFrame) {
        cancelAnimationFrame(frame)
        frame = 0
      }

      if (!started) {
        return
      }

      started = false

      if (canQuery) {
        for (const el of document.querySelectorAll(`[${SKIP_ATTR}]`)) {
          el.removeAttribute(SKIP_ATTR)
        }
      }
    }

    // The subscription fires IMMEDIATELY (nanostores), so it writes the first
    // paint too and every save lands in the live stylesheet without a reload.
    // With durationMs = 0 the builder returns '' and the observer / per-frame
    // route watch / skip stamp must not run at all: the feature is off and
    // nothing needs watching. Enabling re-snaps the stamps; disabling tears
    // the observer down and clears every stamp.
    const unsubscribe = $prefs.subscribe(() => {
      const nextCss = buildCss(prefs())

      style.textContent = nextCss

      if (nextCss) {
        startWatching()
      } else {
        stopWatching()
      }
    })

    // A <style> is not a registered contribution: disabling or unloading the
    // plugin would leave it applied until the window reloads. The runtime
    // loader disposes the previous incarnation BEFORE register() on a reload,
    // so the next register() creates the element again.
    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        unsubscribe()
        style.remove()
        stopWatching()
        observer?.disconnect()
      })
    }
  }
}
