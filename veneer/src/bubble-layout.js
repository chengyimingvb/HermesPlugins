/**
 * bubble-layout — make the user's chat bubble fill the conversation column,
 * styled like the classic shell's bubble, with an accent-driven bubble fill.
 *
 * Portal shell only: the user prompt is content-sized and right-anchored
 * (`aui_user-bubble-actions`: width fit-content, max-width min(100%, max(23.75rem, 60%)),
 * align-self flex-end), while the assistant body already spans the column. The
 * plugin SDK has no slot for a message bubble, so this is a stylesheet job: one
 * injected <style> lifts the cap and puts the bubble's surface back to the
 * classic values redesign.css overrode (radius, padding, fill, border, ink,
 * line height), keeps the text left-aligned, widens the attachment row, and
 * moves the hover time/restore tail back inside the bubble's end corner.
 *
 * Bubble fill is built from preferences (knobs on the Veneer settings page):
 *   base    = custom bubbleColor, else the new UI's bubble fill (--portal-conversation-fill)
 *   accent  = base mixed with var(--ui-accent) at accentStrength % (0–100)
 *   overlay = that mixed with overlayColor at overlayStrength % (0–100)
 *   final   = that thinned by the native Message Bubble transparency lever
 * The stylesheet is rebuilt on the preference atom, so a save lands in the
 * running window without a reload; var(--ui-accent) keeps it following live
 * accent changes.
 *
 * Entry animation: the newest turn only — the message group that carries the
 * `data-bubble-layout-newest` stamp, written from a MutationObserver microtask
 * in register() (a CSS `:has(~ …)` / `:nth-last-child(… of …)` selector names
 * the same row but costs 20–30ms of style recalc per mutation on a long
 * transcript, which stalls the send frame and breaks follow-to-bottom). A CSS
 * animation plays once per mount, so the row the user just sent rises and fades
 * in while already-mounted history stays still. Only the user bubble animates:
 * core already slides every assistant message in (`useEnterAnimation`, 180ms),
 * and a second transform on the content read as a double motion. Knobs
 * (duration / offset / easing) sit on the Veneer settings page; duration 0
 * injects no animation rules at all.
 *
 * No core edit. Disable the plugin to restore the stock layout.
 *
 * Plain ESM, loaded uncompiled. Only react / react/jsx-runtime /
 * @hermes/plugin-sdk resolve as bare specifiers.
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

const ID = 'bubble-layout'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'layout'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'bubble-layout-css'

/** The portal shell's transcript column, excluding the HUD band. */
const SCOPE = ":root[data-shell='portal'] [data-slot='aui_thread-content']"
const NOT_HUD = ':not([data-hud-shell] *)'

/** Newest-turn stamp: written by the observer in register(), read by the CSS. */
const NEWEST_ATTR = 'data-bubble-layout-newest'
const GROUP_SLOT = "[data-slot='aui_message-group']"
const CONTENT_SLOT = "[data-slot='aui_thread-content']"

// ── i18n ─────────────────────────────────────────────────────────────────
// Strings live in this plugin's own bundles; the app's active locale picks one.

const MESSAGES = {
  zh: {
    settings: {
      intro: '按配置（profile）保存，保存后立即生效；恢复默认可随时退回。',
      colorLabel: '气泡底色',
      colorPlaceholder: '留空 = 跟随主题',
      colorHint:
        '任意 CSS 颜色，如 #1f6feb、rgba(31,111,235,.6)；留空使用新版 UI 的气泡底色（Portal conversation fill）。无效值按留空处理。它也是强调色 / 叠加色混合的基底。',
      accentLabel: '强调色强度（%）',
      accentHint:
        '把应用的强调色（设置 ▸ 外观 ▸ 强调色）按此比例混入气泡底色；0 = 不混入，100 = 纯强调色。实时跟随强调色变化。',
      overlayLabel: '叠加色',
      overlayPlaceholder: '留空 = 不叠加',
      overlayHint: '在底色（含强调色混合）之上再叠一层颜色，如 #ffffff（配合下方强度，通常设 5–15）；留空不生效。',
      overlayStrengthLabel: '叠加色强度（%）',
      overlayStrengthHint: '叠加色在最终气泡底色里占的比例；叠加色留空时不生效。',
      transparencyHint: '透明度仍由「设置 ▸ 外观 ▸ 消息气泡透明度」控制。',
      enterLabel: '新消息出现动画（ms）',
      enterHint:
        '0–1000；0 = 关闭动画，气泡直接出现。从下方上浮并淡入，只作用于最新一回合（后面没有更新的消息行）；切换对话时整段对话淡入，不再重播气泡动画。',
      enterOffsetLabel: '出现位移（px）',
      enterOffsetHint: '−24–24；正数从下方上浮，负数从上方落下，0 = 只淡入不动。',
      enterEasingLabel: '缓动曲线',
      enterEasingHint: '出现动画从 0 到 1 的速度曲线；snap 起手快、末尾平滑吸附到位（无回弹）。',
      enterEasing: {
        snap: 'snap（上滑吸附）',
        'ease-out': 'ease-out（起手最快）',
        ease: 'ease（先快后慢）',
        linear: 'linear（匀速）'
      }
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    settings: {
      intro: 'Saved per profile and applied immediately; Reset restores the defaults.',
      colorLabel: 'Bubble base colour',
      colorPlaceholder: 'Blank = theme default',
      colorHint:
        'Any CSS colour, e.g. #1f6feb or rgba(31,111,235,.6); blank uses the new UI bubble fill (the portal conversation fill). Invalid values count as blank. It is also the base the accent / overlay mixes start from.',
      accentLabel: 'Accent strength (%)',
      accentHint:
        'Mixes the app accent (Settings ▸ Appearance ▸ Accent) into the bubble base at this ratio; 0 = none, 100 = pure accent. Follows live accent changes.',
      overlayLabel: 'Overlay colour',
      overlayPlaceholder: 'Blank = none',
      overlayHint: 'An extra colour layered over the base (after the accent mix), e.g. #ffffff with a small strength (5–15); blank disables it.',
      overlayStrengthLabel: 'Overlay strength (%)',
      overlayStrengthHint: 'Share of the overlay colour in the final bubble fill; ignored while the overlay colour is blank.',
      transparencyHint: 'The native transparency setting (Settings ▸ Appearance ▸ Message Bubble) still applies.',
      enterLabel: 'New-message entry animation (ms)',
      enterHint:
        '0–1000; 0 turns it off and bubbles appear instantly. Rises from below while fading in, newest turn only (no later message row); a chat switch fades the whole transcript in instead of replaying it.',
      enterOffsetLabel: 'Entry offset (px)',
      enterOffsetHint: '−24–24; positive rises from below, negative drops from above, 0 = fade only.',
      enterEasingLabel: 'Easing curve',
      enterEasingHint: 'How the entry goes 0 → 1; snap starts fast and settles into place without overshoot.',
      enterEasing: {
        snap: 'snap (slide up and settle)',
        'ease-out': 'ease-out (fast start)',
        ease: 'ease (slow finish)',
        linear: 'linear (constant)'
      }
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' }
  }
}

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Read through a COERCING reader: a hand-edited or half-written record must
// not poison the stylesheet. Colours land inside a CSS declaration built by
// buildCss(), so they are validated twice: no declaration-breaking
// characters, then a real colour check (CSS.supports in the app; a
// conservative token pattern in the headless test harness, which has no CSS
// global).

const PREF_KEY = 'prefs'
const PREF_DEFAULTS = {
  bubbleColor: '',
  accentStrength: 2,
  overlayColor: '',
  overlayStrength: 15,
  enterMs: 260,
  enterOffsetPx: 10,
  enterEasing: 'snap'
}
const COLOR_MAX = 100
const STRENGTH_MIN = 0
const STRENGTH_MAX = 100
const ENTER_MS_MAX = 1000
const ENTER_OFFSET_MAX = 24
const ENTER_EASINGS = ['snap', 'ease-out', 'ease', 'linear']
/** CSS easing for each option: `snap` decelerates into place with no overshoot
 *  (an overshoot read as a wobble on the sticky prompt). */
const ENTER_EASING_CSS = {
  snap: 'cubic-bezier(0.16, 1, 0.3, 1)',
  'ease-out': 'ease-out',
  ease: 'ease',
  linear: 'linear'
}

const COLOR_PATTERN =
  /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\([^()]*\)|[a-z]+)$/i

function normalizeColor(value) {
  if (typeof value !== 'string') {
    return ''
  }

  const text = value.trim()

  if (!text || text.length > COLOR_MAX) {
    return ''
  }

  if (/[;{}\r\n]/.test(text)) {
    return ''
  }

  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    return CSS.supports('color', text) ? text : ''
  }

  return COLOR_PATTERN.test(text) ? text : ''
}

const clampPercent = (value, fallback) => {
  // '' / null / false are not "0": Number() turns them into a finite zero, so a
  // cleared input would silently persist 0 instead of falling back to the default.
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(STRENGTH_MAX, Math.max(STRENGTH_MIN, n)) : fallback
}

const clampInt = (value, min, max, fallback) => {
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  const n = numeric ? Math.round(Number(value)) : NaN

  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

const clampEnterMs = value => clampInt(value, 0, ENTER_MS_MAX, PREF_DEFAULTS.enterMs)
const clampEnterOffset = value => clampInt(value, -ENTER_OFFSET_MAX, ENTER_OFFSET_MAX, PREF_DEFAULTS.enterOffsetPx)
const normalizeEnterEasing = value => (ENTER_EASINGS.includes(value) ? value : PREF_DEFAULTS.enterEasing)

let store = null

/** `readPrefs`' coercion over an in-memory draft (the settings page's shape). */
function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}

  return {
    bubbleColor: normalizeColor(source.bubbleColor),
    accentStrength: clampPercent(source.accentStrength, PREF_DEFAULTS.accentStrength),
    overlayColor: normalizeColor(source.overlayColor),
    overlayStrength: clampPercent(source.overlayStrength, PREF_DEFAULTS.overlayStrength),
    enterMs: clampEnterMs(source.enterMs),
    enterOffsetPx: clampEnterOffset(source.enterOffsetPx),
    enterEasing: normalizeEnterEasing(source.enterEasing)
  }
}

function readPrefs() {
  let raw = {}

  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (error) {
    console.warn('[bubble-layout] prefs', error instanceof Error ? error.message : error)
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
    console.warn('[bubble-layout] prefs save', error instanceof Error ? error.message : error)
  }

  // The atom is what the running instance reads (the stylesheet subscription
  // and the settings page), so a saved record has to land in it too.
  $prefs.set(clean)

  return clean
}

const $prefs = atom(PREF_DEFAULTS)

const prefs = () => $prefs.get()

/**
 * The bubble fill. Starts from the chosen base, or the new UI's bubble fill
 * when blank: `--portal-conversation-fill` (redesign.css redefines
 * `--dt-user-bubble` to a mix of that ALREADY thinned by --user-bubble-keep, so
 * using it here would apply the transparency lever twice). Falls back to the
 * classic `--ui-chat-bubble-background` if the portal token is absent. Then
 * mixes var(--ui-accent) in at accentStrength %, the overlay colour at
 * overlayStrength %, and finally thins the result by the Settings → Appearance
 * → Message Bubble lever.
 */
const bubbleFill = p => {
  const source = p && typeof p === 'object' ? p : {}
  const base =
    normalizeColor(source.bubbleColor) || 'var(--portal-conversation-fill, var(--ui-chat-bubble-background))'
  const accent = clampPercent(source.accentStrength, PREF_DEFAULTS.accentStrength)
  const overlay = normalizeColor(source.overlayColor)
  const overlayStrength = clampPercent(source.overlayStrength, PREF_DEFAULTS.overlayStrength)

  let fill = base

  if (accent > 0) {
    fill = `color-mix(in srgb, var(--ui-accent) ${accent}%, ${fill})`
  }

  if (overlay && overlayStrength > 0) {
    fill = `color-mix(in srgb, ${overlay} ${overlayStrength}%, ${fill})`
  }

  return `color-mix(in srgb, ${fill} var(--user-bubble-keep, 100%), transparent)`
}

/**
 * Selectors are DELIBERATELY more specific than core's portal rules: those are
 * emitted unlayered from the app's own CSS (built `main-*.css`), so the
 * cascade-layer advantage a plugin has against Tailwind utilities does NOT
 * apply to them. Core's `[data-slot='aui_user-bubble-actions']` rule is
 * (0,3,0) and `.composer-human-message:hover` is (0,4,0); the extra
 * `aui_thread-content` ancestor and `:not([data-hud-shell] *)` push every rule
 * here past them without `!important` (the user's transparency and theme
 * settings must stay able to win a later revision).
 *
 * Classic surface values come from the shipped bubble classes
 * (`USER_BUBBLE_BASE_CLASS` / `bubbleClassName` in user-message.tsx):
 * rounded-xl = calc(var(--radius-scalar) * 1rem), px-3 py-2 pr-9,
 * border --ui-stroke-tertiary (hover secondary), text-foreground/95, leading
 * --dt-line-height (1.5 on the classic root — the portal transcript shadows
 * that var to 1.6, so the number is pinned).
 */

/** Keyframes name for the newest-turn entry animation. */
const ENTER_KEYFRAMES = 'bubble-layout-enter'

/**
 * Entry animation for the NEWEST turn only: the message group with no later
 * group. A CSS animation plays once per mount, so scoping to that group makes
 * the bubble the user just sent animate while already-mounted history stays
 * still. Only the user bubble animates — core already slides every assistant
 * message in (useEnterAnimation, 180ms), so a second transform there reads as
 * a double motion. duration 0 returns no lines at all (stock snap). No
 * fill-mode: the translate must not outlive the animation on a sticky bubble.
 */
const enterCss = p => {
  const source = p && typeof p === 'object' ? p : {}
  const duration = clampEnterMs(source.enterMs)
  const offset = clampEnterOffset(source.enterOffsetPx)
  const easing = ENTER_EASING_CSS[normalizeEnterEasing(source.enterEasing)]

  if (duration === 0) {
    return []
  }

  return [
    '/* entry animation: newest turn only (stamped by the observer), user bubble only —',
    '   core already slides each assistant message in (useEnterAnimation, 180ms), so a',
    '   second transform there reads as a double motion */',
    `${SCOPE} ${GROUP_SLOT}[${NEWEST_ATTR}] [data-slot='aui_turn-pair']${NOT_HUD} .composer-human-message:not([data-slot='aui_edit-composer-root'] *) {`,
    `  animation: ${ENTER_KEYFRAMES} ${duration}ms ${easing};`,
    '}',
    `@keyframes ${ENTER_KEYFRAMES} { from { opacity: 0; translate: 0 ${offset}px; } to { opacity: 1; translate: 0 0; } }`,
    '/* reduced motion: the bubble appears in place (the CSS animation is the only motion) */',
    '@media (prefers-reduced-motion: reduce) {',
    `  ${SCOPE} ${GROUP_SLOT}[${NEWEST_ATTR}] [data-slot='aui_turn-pair']${NOT_HUD} .composer-human-message:not([data-slot='aui_edit-composer-root'] *) { animation: none; }`,
    '}'
  ]
}

const buildCss = p => {
  const fill = bubbleFill(p)

  return [
    '/* bubble card: full column width (was fit-content, capped at 60%, right-anchored) */',
    `${SCOPE} [data-slot='aui_user-bubble-actions']${NOT_HUD} {`,
    '  width: 100%;',
    '  max-width: none;',
    '  align-self: stretch;',
    '}',
    '/* bubble surface + metrics: the classic shell bubble, un-overriding redesign.css */',
    '/* (an inline edit bubble is core\'s own state and keeps its core styling) */',
    `${SCOPE} .composer-human-message${NOT_HUD}:not([data-slot='aui_edit-composer-root'] *) {`,
    '  border-radius: calc(var(--radius-scalar) * 1rem);',
    '  padding: 0.5rem 2.25rem 0.5rem 0.75rem;',
    `  background-color: ${fill};`,
    '  border-color: var(--ui-stroke-tertiary);',
    '  color: color-mix(in oklab, var(--dt-foreground) 95%, transparent);',
    '  line-height: 1.5;',
    '  text-align: left;',
    '}',
    `${SCOPE} .composer-human-message${NOT_HUD}:not([data-slot='aui_edit-composer-root'] *):hover {`,
    '  border-color: var(--ui-stroke-secondary);',
    '}',
    '/* the assistant body stays left-aligned too (explicit, not inherited) */',
    `${SCOPE} [data-slot='aui_assistant-message-content']${NOT_HUD} .aui-md {`,
    '  text-align: left;',
    '}',
    '/* attachments follow the bubble: same width, start edge, left text */',
    `${SCOPE} [data-slot='aui_user-message-attachments']${NOT_HUD} {`,
    '  width: 100%;',
    '  max-width: none;',
    '  align-self: stretch;',
    '  justify-content: flex-start;',
    '  text-align: left;',
    '}',
    `${SCOPE} [data-slot='aui_user-message-attachments']${NOT_HUD} [data-slot='aui_embedded-images'] {`,
    '  justify-content: flex-start;',
    '}',
    '/* time/restore tail: back in the bubble\'s bottom-right corner, classic metrics and plate */',
    `${SCOPE} [data-slot='aui_user-bubble-tail']${NOT_HUD} {`,
    '  inset: auto 0.5rem 0.5rem auto;',
    '  height: auto;',
    '  padding: 0 0 0 0.25rem;',
    `  background-color: ${fill};`,
    '}',
    ...enterCss(p)
  ].join('\n')
}

// ── newest-turn stamp ───────────────────────────────────────────────────────

/** Last message group inside one transcript content root, or null. */
const newestGroupOf = root => {
  const groups = root.querySelectorAll(GROUP_SLOT)

  return groups.length ? groups[groups.length - 1] : null
}

/** Apply one newest-group difference write without touching the DOM when unchanged. */
const stampGroup = (newest, previous, animate) => {
  if (previous && previous !== newest) {
    previous.removeAttribute(NEWEST_ATTR)
  }

  if (!newest) {
    return null
  }

  // Re-add when the attribute is missing too: a node that was detached and
  // re-inserted is the same object (newest === previous) but lost its stamp.
  if (animate && (newest !== previous || newest.getAttribute(NEWEST_ATTR) === null)) {
    newest.setAttribute(NEWEST_ATTR, '')
  }

  return newest
}

/**
 * Write the newest-turn stamp for one content root as a DIFFERENCE write and
 * return the group it now belongs to (null when the root has no group).
 * `animate` false (a removal-only batch) drops a stale stamp without replaying
 * the entry animation on the older row that becomes newest.
 */
function stampNewest(root, previous, animate) {
  return stampGroup(newestGroupOf(root), previous, animate)
}

/**
 * A mutation only matters when it brings or removes a whole message group (or
 * a content root carrying them): streaming text inside the newest group leaves
 * the stamp alone. ADDED nodes only — removed subtrees are never queried.
 */
const carriesGroup = node =>
  node.nodeType === 1 &&
  node.isConnected !== false &&
  (node.getAttribute('data-slot') === 'aui_message-group' ||
    (node.childElementCount !== 0 && Boolean(node.querySelector(GROUP_SLOT))))

/** Whether `node` is `root` or sits inside it (no selector query). */
const isElementIn = (node, root) => {
  if (!node || !root) {
    return false
  }

  if (node === root) {
    return true
  }

  if (typeof root.contains === 'function') {
    return root.contains(node)
  }

  let current = node.parentNode || null

  while (current) {
    if (current === root) {
      return true
    }

    current = current.parentNode || null
  }

  return false
}

/** Last message group inside one ADDED node (never walks removed subtrees). */
const lastGroupIn = node => {
  if (!node || node.nodeType !== 1) {
    return null
  }

  if (typeof node.matches === 'function' && node.matches(GROUP_SLOT)) {
    return node
  }

  if (
    typeof node.getAttribute === 'function' &&
    node.getAttribute('data-slot') === 'aui_message-group'
  ) {
    return node
  }

  if (node.childElementCount === 0 || typeof node.querySelectorAll !== 'function') {
    return null
  }

  const groups = node.querySelectorAll(GROUP_SLOT)

  return groups.length ? groups[groups.length - 1] : null
}

/** Content roots touched by this batch: targets already inside one, or added roots. */
const contentRootsOf = (records, mounted = new Set()) => {
  const roots = new Set()

  for (const record of records) {
    const rawTarget = record?.target
    const target = rawTarget && rawTarget.nodeType === 1 ? rawTarget : rawTarget?.parentElement

    if (target && typeof target.closest === 'function') {
      const host = target.closest(CONTENT_SLOT)

      if (host) {
        roots.add(host)
      }
    }

    for (const node of record?.addedNodes || []) {
      if (!node || node.nodeType !== 1 || node.isConnected === false) {
        continue
      }

      if (typeof node.matches === 'function' && node.matches(CONTENT_SLOT)) {
        roots.add(node)
        mounted.add(node)
        continue
      }

      if (node.childElementCount !== 0 && typeof node.querySelectorAll === 'function') {
        for (const inner of node.querySelectorAll(CONTENT_SLOT)) {
          roots.add(inner)
          mounted.add(inner)
        }
      }
    }
  }

  return roots
}

/** Newest group a batch ADDED inside one root, or null when it added none. */
const addedNewestIn = (root, records) => {
  let candidate = null

  for (const record of records) {
    for (const node of record?.addedNodes || []) {
      if (!node || node.nodeType !== 1 || !isElementIn(node, root)) {
        continue
      }

      const group = lastGroupIn(node)

      if (!group) {
        continue
      }

      if (
        candidate &&
        typeof candidate.compareDocumentPosition === 'function' &&
        typeof group.compareDocumentPosition === 'function' &&
        (candidate.compareDocumentPosition(group) & 4) === 0
      ) {
        continue
      }

      candidate = group
    }
  }

  return candidate
}

/**
 * Whether one mutation batch added or removed an element. Removed nodes are
 * never queried: a chat switch detaches the whole transcript (thousands of
 * detached nodes), so any removed element marks the batch touched and the
 * still-attached root decides the new newest.
 */
function groupBatchEffect(records) {
  let touched = false

  for (const record of records) {
    for (const node of record.addedNodes || []) {
      if (carriesGroup(node)) {
        return { touched: true, added: true }
      }
    }

    for (const node of record.removedNodes || []) {
      if (node && node.nodeType === 1) {
        touched = true
      }
    }
  }

  return { touched, added: false }
}

// ── settings page ─────────────────────────────────────────────────────────
// A local draft that is written on Save, not per keystroke: a half-typed colour
// or number would otherwise land in the live stylesheet on every character.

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
  const swatch = color => {
    const valid = normalizeColor(color)

    return {
      width: 16,
      height: 16,
      flex: '0 0 auto',
      borderRadius: 4,
      border: '1px solid var(--ui-stroke-tertiary)',
      background: valid || 'transparent'
    }
  }
  const colourField = (key, label, placeholder, hint) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsxs('div', {
          className: 'flex items-center gap-2',
          children: [
            jsx('span', { 'aria-hidden': true, style: key === 'bubbleColor' ? { ...swatch(draft.bubbleColor), background: bubbleFill(draft) } : swatch(draft[key]) }),
            jsx(Input, { value: draft[key], placeholder, onChange: set(key) })
          ]
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })
  const percentField = (key, label, hint) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsx(Input, {
          type: 'number',
          min: STRENGTH_MIN,
          max: STRENGTH_MAX,
          step: 1,
          value: draft[key],
          onChange: set(key)
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })
  const numberField = (key, label, hint, min, max) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsx(Input, { type: 'number', min, max, step: 1, value: draft[key], onChange: set(key) }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })
  const easingField = (key, label, hint) =>
    jsxs('label', {
      className: 'flex flex-col gap-1',
      children: [
        jsx('span', { className: 'text-xs font-medium', children: label }),
        jsxs(Select, {
          value: normalizeEnterEasing(draft[key]),
          onValueChange: value => setDraft(previous => ({ ...previous, [key]: value })),
          children: [
            jsx(SelectTrigger, { style: { width: '14rem' }, children: jsx(SelectValue, {}) }),
            jsx(SelectContent, {
              children: ENTER_EASINGS.map(option =>
                jsx(SelectItem, { value: option, children: t(`settings.enterEasing.${option}`) }, option)
              )
            })
          ]
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: hint })
      ]
    })

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      colourField('bubbleColor', t('settings.colorLabel'), t('settings.colorPlaceholder'), t('settings.colorHint')),
      percentField('accentStrength', t('settings.accentLabel'), t('settings.accentHint')),
      colourField('overlayColor', t('settings.overlayLabel'), t('settings.overlayPlaceholder'), t('settings.overlayHint')),
      percentField(
        'overlayStrength',
        t('settings.overlayStrengthLabel'),
        t('settings.overlayStrengthHint')
      ),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.transparencyHint') }),
      numberField('enterMs', t('settings.enterLabel'), t('settings.enterHint'), 0, ENTER_MS_MAX),
      numberField(
        'enterOffsetPx',
        t('settings.enterOffsetLabel'),
        t('settings.enterOffsetHint'),
        -ENTER_OFFSET_MAX,
        ENTER_OFFSET_MAX
      ),
      easingField('enterEasing', t('settings.enterEasingLabel'), t('settings.enterEasingHint')),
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

function bindObserver(ctx, callback, target, options) {
  if (ctx && typeof ctx.observeMutations === 'function') {
    const off = ctx.observeMutations(callback, options)

    return {
      disconnect() {
        if (typeof off === 'function') {
          off()
        }
      }
    }
  }

  if (typeof MutationObserver !== 'function') {
    return null
  }

  const observer = new MutationObserver(callback)
  observer.observe(target, options)

  return observer
}

export default {
  id: ID,
  name: 'Bubble layout',
  description: 'Makes the user chat bubble span the conversation column in the Portal shell: classic styling, left-aligned text, accent-mixed fill, newest-turn entry animation — knobs on the Veneer page.',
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

    // ── newest-turn stamp ──────────────────────────────────────────────────
    // CSS has no cheap way to name "the last message group": `:has(~ …)` and
    // `:nth-last-child(1 of …)` both re-run a sibling match over the whole
    // transcript on every mutation — measured 27–29ms (has) / 21ms (nth) per
    // appended row at 1,200 turns / 15.6k nodes, vs ~1ms without, and 1.7ms
    // with this attribute. That stall is what made sending a message hitch and
    // broke the follow-to-bottom settle, so the row is stamped from a
    // MutationObserver microtask instead: before paint, so the animation still
    // starts on the mount frame, and as a DIFFERENCE write, so an unchanged
    // newest row is never re-stamped (re-adding the attribute restarts it).
    let stamped = new WeakMap()
    let observer = null
    let observing = false

    const hasEntryAnimation = p => enterCss(p).length > 0

    const restamp = (root, animate, newest) => {
      // A root detached within this same mutation batch is off screen: never
      // scan its subtree (nodes without isConnected keep the old behavior).
      if (root.isConnected === false) {
        stamped.delete(root)
        return
      }

      // A chat switch already draws the whole transcript in (the fade module):
      // replaying the entry animation on its newest bubble too reads as a double
      // motion, so the stamp write stays off while the switch marker is set.
      const surface =
        typeof root.closest === 'function' ? root.closest('[data-chat-surface]') : null
      const quiet =
        Boolean(surface) &&
        typeof surface.hasAttribute === 'function' &&
        surface.hasAttribute('data-session-switching')

      const stamp = stampGroup(
        newest === undefined ? newestGroupOf(root) : newest,
        stamped.get(root) || null,
        animate && !quiet
      )

      if (stamp) {
        stamped.set(root, stamp)
      } else {
        stamped.delete(root)
      }
    }

    const stopStamping = () => {
      observing = false
      observer?.disconnect()

      if (!observer || typeof observer.observe !== 'function') {
        observer = null
      }

      for (const el of document.querySelectorAll(`[${NEWEST_ATTR}]`)) {
        el.removeAttribute(NEWEST_ATTR)
      }

      stamped = new WeakMap()
    }

    const startStamping = () => {
      if (observing) {
        return
      }

      if (!observer) {
        observer = bindObserver(
          ctx,
          records => {
            const { touched, added } = groupBatchEffect(records)

            if (!touched) {
              return
            }

            const mounted = new Set()
            for (const root of contentRootsOf(records, mounted)) {
              if (root.isConnected === false) {
                stamped.delete(root)
                continue
              }

              const previous = stamped.get(root) || null

              if (added) {
                const candidate = addedNewestIn(root, records)

                // Loading older history prepends groups. Keep the tail and its
                // animation untouched while it still follows the added row.
                if (candidate && previous && isElementIn(previous, root) &&
                    (candidate.compareDocumentPosition?.(previous) & 4)) {
                  continue
                }

                // An addition in another pane must not animate or rescan this
                // one. A newly mounted root can be nested in a larger subtree.
                if (candidate || mounted.has(root)) {
                  restamp(root, true, candidate || undefined)
                  continue
                }
              }

              // Removal-only: never query removed subtrees. Keep the tracked
              // newest while it is still inside the root; else scan the live root.
              if (previous && isElementIn(previous, root)) {
                restamp(root, false, previous)
              } else {
                restamp(root, false)
              }
            }
          },
          document.documentElement || document.body,
          { childList: true, subtree: true, elementsOnly: true }
        )
      } else if (typeof observer.observe === 'function') {
        observer.observe(document.documentElement || document.body, { childList: true, subtree: true })
      }

      if (!observer) {
        return
      }

      observing = true

      // Track the current newest group without stamping it: a stamp on an
      // already-mounted bubble would replay the entry animation on plugin
      // load or when the duration is turned back on. Only a later added
      // group is stamped (and animated).
      for (const root of document.querySelectorAll(CONTENT_SLOT)) {
        restamp(root, false)
      }
    }

    const syncStamping = p => {
      if (hasEntryAnimation(p)) {
        startStamping()
      } else {
        stopStamping()
      }
    }

    // The subscription fires IMMEDIATELY (nanostores), so it writes the first
    // paint too and every save lands in the live stylesheet without a reload.
    // enterMs = 0 means no entry animation rules: the observer and stamping
    // stop (and existing stamps clear); re-enabling tracks the newest group
    // again without replaying the animation on the already-visible bubble.
    const unsubscribe = $prefs.subscribe(() => {
      style.textContent = buildCss(prefs())
      syncStamping(prefs())
    })

    // A <style> is not a registered contribution: disabling or unloading the
    // plugin would leave it applied until the window reloads. The runtime
    // loader disposes the previous incarnation BEFORE register() on a reload,
    // so the next register() creates the element again.
    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        unsubscribe()
        style.remove()
        observer?.disconnect()
        observing = false

        for (const el of document.querySelectorAll(`[${NEWEST_ATTR}]`)) {
          el.removeAttribute(NEWEST_ATTR)
        }
      })
    }
  }
}
