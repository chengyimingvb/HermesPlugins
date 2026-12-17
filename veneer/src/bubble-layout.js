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
 * Bubble fill is built from preferences (Settings ▸ Plugins ▸ Bubble layout):
 *   base    = custom bubbleColor, else the new UI's bubble fill (--portal-conversation-fill)
 *   accent  = base mixed with var(--ui-accent) at accentStrength % (0–100)
 *   overlay = that mixed with overlayColor at overlayStrength % (0–100)
 *   final   = that thinned by the native Message Bubble transparency lever
 * The stylesheet is rebuilt on the preference atom, so a save lands in the
 * running window without a reload; var(--ui-accent) keeps it following live
 * accent changes.
 *
 * No core edit. Disable the plugin to restore the stock layout.
 *
 * Plain ESM, loaded uncompiled. Only react / react/jsx-runtime /
 * @hermes/plugin-sdk resolve as bare specifiers.
 */

import { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, Button, host, Input, usePluginI18n, useValue } from '@hermes/plugin-sdk'

const ID = 'bubble-layout'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'layout'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'bubble-layout-css'

/** The portal shell's transcript column, excluding the HUD band. */
const SCOPE = ":root[data-shell='portal'] [data-slot='aui_thread-content']"
const NOT_HUD = ':not([data-hud-shell] *)'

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
      transparencyHint: '透明度仍由「设置 ▸ 外观 ▸ 消息气泡透明度」控制。'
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
      transparencyHint: 'The native transparency setting (Settings ▸ Appearance ▸ Message Bubble) still applies.'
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
  accentStrength: 15,
  overlayColor: '',
  overlayStrength: 15
}
const COLOR_MAX = 100
const STRENGTH_MIN = 0
const STRENGTH_MAX = 100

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

let store = null

/** `readPrefs`' coercion over an in-memory draft (the settings page's shape). */
function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}

  return {
    bubbleColor: normalizeColor(source.bubbleColor),
    accentStrength: clampPercent(source.accentStrength, PREF_DEFAULTS.accentStrength),
    overlayColor: normalizeColor(source.overlayColor),
    overlayStrength: clampPercent(source.overlayStrength, PREF_DEFAULTS.overlayStrength)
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
  ].join('\n')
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

export default {
  id: ID,
  name: 'Bubble layout',
  description: 'Makes the user chat bubble span the conversation column in the Portal shell, with classic bubble styling, left-aligned text and accent-mixed fill — Settings ▸ Plugins ▸ Bubble layout.',
  messages: MESSAGES,
  register(ctx) {
    store = ctx.storage
    $prefs.set(readPrefs())

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs-layout',
        // A product name in both bundles, so the rail label stays literal.
        title: 'Bubble layout',
        icon: 'paintcan',
        order: 72,
        render: () => jsx(SettingsPage, {})
      })
    }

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

    // The subscription fires IMMEDIATELY (nanostores), so it writes the first
    // paint too and every save lands in the live stylesheet without a reload.
    const unsubscribe = $prefs.subscribe(() => {
      style.textContent = buildCss(prefs())
    })

    // A <style> is not a registered contribution: disabling or unloading the
    // plugin would leave it applied until the window reloads. The runtime
    // loader disposes the previous incarnation BEFORE register() on a reload,
    // so the next register() creates the element again.
    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        unsubscribe()
        style.remove()
      })
    }
  }
}
