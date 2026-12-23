/**
 * quick-commands — a 「快捷指令」 row in the composer's "+" menu that opens a
 * panel of user-configured prompts; clicking one appends its prompt to the
 * composer that opened the menu.
 *
 * Two plugin contributions, no core edit:
 *   composer.attachments (data) — the "+" menu row. Both shells render plugin
 *     attachment providers (classic app/chat/composer/context-menu.tsx, portal
 *     app/chat/composer/portal/portal-attach-menu.tsx); core's seam offers one
 *     row with label/icon/run, never a submenu, which is why the row opens a
 *     panel instead.
 *   composer.top (render) — the per-composer host: renders nothing until the
 *     row sets $panel, then opens the SDK Dialog. composer.top is mounted in
 *     both shells, adds no layout node while it returns null, and gives the
 *     host its own `useComposerSession()` (the session its composer speaks for).
 *
 * The panel lists the commands as tinted chips (label only; the prompt is the
 * hover tooltip) grouped by their optional category, and inserts through
 * `host.composer.insertText(target, prompt, { mode: 'block' })` — a paragraph
 * appended at the end of that draft. The address is the session id, or `'new'`
 * for a fresh draft (`null` would resolve to whichever composer is active).
 * The row records `host.state.focusedSessionId`; matching hosts claim the
 * request once, so even two panes showing the same session render one dialog.
 *
 * Commands are edited on the Veneer settings page (Settings ▸ Plugins ▸
 * Veneer, under this module's switch) and stored in `commands.prefs`. The
 * reader coerces every field (label, prompt, optional category, palette
 * colour): a hand-edited record cannot poison the panel, and an empty list is
 * a real value ("no commands"), never a fallback to the defaults.
 *
 * Plain ESM; only react / react/jsx-runtime / @hermes/plugin-sdk resolve.
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import {
  atom,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  host,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  Tip,
  useComposerSession,
  usePluginI18n,
  useValue
} from '@hermes/plugin-sdk'

const ID = 'quick-commands'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const VENEER_ID = 'veneer'
const I18N_NS = 'commands'

const PREF_KEY = 'prefs'
const MAX_COMMANDS = 30
const LABEL_MAX = 40
const PROMPT_MAX = 4000
const CATEGORY_MAX = 20

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'veneer-commands-css'

/** Chips read the inline --veneer-qc-* vars. An injected <style> is unlayered,
 *  so these rules beat the button variant's layered utility classes (tint and
 *  hover both hold, and the focus ring stays the variant's own). */
const CSS = [
  '[data-veneer-qc-chip] {',
  '  background-color: var(--veneer-qc-bg);',
  '  color: var(--veneer-qc-fg);',
  '}',
  '[data-veneer-qc-chip]:hover,',
  '[data-veneer-qc-chip]:focus-visible {',
  '  background-color: var(--veneer-qc-hover);',
  '  color: var(--veneer-qc-fg);',
  '}'
].join('\n')

/** Chip tint: the stylesheet reads these vars, so hover can repaint without
 *  fighting the button variant's class-based background. */
const tone = hue => ({
  bg: `color-mix(in srgb, ${hue} 16%, transparent)`,
  fg: `color-mix(in srgb, ${hue} 62%, var(--ui-text-primary))`,
  hover: `color-mix(in srgb, ${hue} 28%, transparent)`
})

const CHIP_COLORS = {
  neutral: {
    bg: 'var(--ui-bg-quaternary)',
    fg: 'var(--ui-text-primary)',
    hover: 'var(--chrome-action-hover)'
  },
  blue: tone('#3b82f6'),
  green: tone('#22c55e'),
  amber: tone('#f59e0b'),
  purple: tone('#a855f7'),
  red: tone('#ef4444'),
  cyan: tone('#06b6d4'),
  pink: tone('#ec4899')
}

const CHIP_COLOR_KEYS = Object.keys(CHIP_COLORS)

const DEFAULT_COMMANDS = [
  { label: '执行', prompt: '执行', category: '推进', color: 'green' },
  { label: '继续', prompt: '继续', category: '推进', color: 'green' },
  { label: '测试', prompt: '跑一下测试', category: '推进', color: 'cyan' },
  { label: '修复', prompt: '修复', category: '排查', color: 'red' },
  { label: '定位到', prompt: '定位到', category: '排查', color: 'amber' },
  { label: '解释', prompt: '解释一下', category: '排查', color: 'purple' },
  { label: '增加需求', prompt: '增加需求', category: '需求', color: 'blue' },
  { label: '评审', prompt: '评审一下刚才的改动', category: '需求', color: 'purple' },
  { label: '总结', prompt: '总结一下上面的内容', category: '需求', color: 'neutral' }
]

const PREF_DEFAULTS = { commands: DEFAULT_COMMANDS.map(command => ({ ...command })) }

const MESSAGES = {
  zh: {
    menuLabel: '快捷指令',
    dialogTitle: '快捷指令',
    dialogDesc: '悬停标签看提示词，点一条追加到输入框末尾。',
    empty: '还没有快捷指令。到 Settings ▸ Plugins ▸ Veneer 里添加。',
    insertFailed: '没能插入输入框，请再试一次',
    settings: {
      intro: '配置「+」菜单里「快捷指令」面板中的指令。名称为空或提示词为空的条目不会保存。',
      labelPlaceholder: '名称，例如：执行',
      promptPlaceholder: '点击后追加到输入框的提示词',
      categoryPlaceholder: '分类（可选）',
      add: '添加指令',
      edit: '编辑',
      done: '完成',
      untitled: '未命名',
      remove: '删除',
      limit: n => `最多 ${n} 条`,
      droppedHint: '保存时，名称或提示词为空的行会被丢弃；同分类的标签在面板里归一组。',
      colors: {
        neutral: '默认（无色）',
        blue: '蓝',
        green: '绿',
        amber: '黄',
        purple: '紫',
        red: '红',
        cyan: '青',
        pink: '粉'
      }
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    menuLabel: 'Quick commands',
    dialogTitle: 'Quick commands',
    dialogDesc: 'Hover a tag to see its prompt; click it to append to the end of the input.',
    empty: 'No quick commands yet. Add them in Settings ▸ Plugins ▸ Veneer.',
    insertFailed: 'Could not insert into the input — try again',
    settings: {
      intro:
        'Configure the commands offered by the Quick commands panel in the + menu. A command needs both a name and a prompt to be saved.',
      labelPlaceholder: 'Name, e.g. Run',
      promptPlaceholder: 'Prompt appended to the input when clicked',
      categoryPlaceholder: 'Category (optional)',
      add: 'Add command',
      edit: 'Edit',
      done: 'Done',
      untitled: 'Untitled',
      remove: 'Remove',
      limit: n => `Up to ${n}`,
      droppedHint: 'Rows with an empty name or prompt are dropped when saving; chips sharing a category are grouped in the panel.',
      colors: {
        neutral: 'Default (no tint)',
        blue: 'Blue',
        green: 'Green',
        amber: 'Amber',
        purple: 'Purple',
        red: 'Red',
        cyan: 'Cyan',
        pink: 'Pink'
      }
    },
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' }
  }
}

const FALLBACK_STRINGS = { menuLabel: '快捷指令' }

let i18nRef = null
let i18nOwner = null

/** Static DOM copy (the "+" menu row label) has no React hook: use the module translator. */
function translate(key) {
  const runtime = i18nRef
  const fullKey = `${I18N_NS}.${key}`

  if (runtime && typeof runtime.t === 'function') {
    try {
      const out = runtime.t(fullKey)

      if (typeof out === 'string' && out && out !== fullKey && out !== key) {
        return out
      }
    } catch {
      // fall through to the built-in copy
    }
  }

  return FALLBACK_STRINGS[key] || key
}

// ── preferences (ctx.storage) ────────────────────────────────────────────

let store = null

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function normalizeCommand(raw) {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, LABEL_MAX) : ''
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, PROMPT_MAX) : ''
  const category = typeof raw.category === 'string' ? raw.category.trim().slice(0, CATEGORY_MAX) : ''
  const color = typeof raw.color === 'string' && hasOwn(CHIP_COLORS, raw.color) ? raw.color : 'neutral'

  return label && prompt ? { label, prompt, category, color } : null
}

function normalizeCommands(value) {
  // A missing / non-array field is "not configured yet" → defaults. An EMPTY
  // array is a real value (the user removed every command) and stays empty.
  if (!Array.isArray(value)) {
    return DEFAULT_COMMANDS.map(command => ({ ...command }))
  }

  const out = []

  for (const raw of value) {
    const command = normalizeCommand(raw)

    if (command) {
      out.push(command)
    }

    if (out.length >= MAX_COMMANDS) {
      break
    }
  }

  return out
}

function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}

  return { commands: normalizeCommands(source.commands) }
}

function readPrefs() {
  let raw = {}

  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (error) {
    console.warn('[veneer] commands prefs', error instanceof Error ? error.message : error)
  }

  return readPrefsFrom(raw)
}

/** Persist, normalised on the way IN as well as on the way out. Merges over the
 *  STORED record so a caller saving one field never wipes another. */
function savePrefs(next) {
  const patch = next && typeof next === 'object' ? next : {}
  const clean = readPrefsFrom({ ...readPrefs(), ...patch })

  try {
    if (store) {
      store.set(PREF_KEY, clean)
    }
  } catch (error) {
    console.warn('[veneer] commands prefs save', error instanceof Error ? error.message : error)
  }

  $prefs.set(clean)

  return clean
}

const $prefs = atom(PREF_DEFAULTS)

/** Group commands by their optional category: named categories in first-seen
 *  order, then the uncategorised ones (no heading) last. */
function groupCommands(commands) {
  const order = []
  const byCategory = new Map()

  for (const command of Array.isArray(commands) ? commands : []) {
    const category = command && typeof command.category === 'string' ? command.category : ''

    if (!byCategory.has(category)) {
      byCategory.set(category, [])
      order.push(category)
    }

    byCategory.get(category).push(command)
  }

  const groups = order.map(category => ({ category, items: byCategory.get(category) }))

  return [...groups.filter(group => group.category), ...groups.filter(group => !group.category)]
}

/** Inline custom properties the module stylesheet consumes for the chip tint. */
function chipStyle(color) {
  const palette = hasOwn(CHIP_COLORS, color) ? CHIP_COLORS[color] : CHIP_COLORS.neutral

  return {
    '--veneer-qc-bg': palette.bg,
    '--veneer-qc-fg': palette.fg,
    '--veneer-qc-hover': palette.hover
  }
}

// ── panel state ───────────────────────────────────────────────────────────

/** Open panel request: null while closed, else the focused session at click
 *  time (`null` = a fresh draft) and the host token that claimed it. */
const $panel = atom(null)

/** Stable per-host token: `useComposerSession()` gives every mounted composer
 *  its own memoized info object, so identity tells duplicate-session panes apart. */
const hostTokens = new WeakMap()
let nextHostToken = 0

function hostToken(info) {
  const key = info && typeof info === 'object' ? info : null

  if (!key) {
    return 0
  }

  let token = hostTokens.get(key)

  if (!token) {
    token = ++nextHostToken
    hostTokens.set(key, token)
  }

  return token
}

function openPanel() {
  let session = null

  try {
    const state = host && host.state
    const atomRef = state && state.focusedSessionId

    if (atomRef && typeof atomRef.get === 'function') {
      session = atomRef.get() || null
    }
  } catch {
    session = null
  }

  $panel.set({ session, owner: null })
}

/** Whether a host answers for the panel's request: session target by runtime or
 *  stored id, draft target only for a host with no session. */
function matchesPanel(info, state) {
  if (!state) {
    return false
  }

  const target = state.session || null

  if (!target) {
    return !(info && info.sessionId)
  }

  return Boolean(info) && (info.sessionId === target || info.storedSessionId === target)
}

/** Only the one host that claimed the request renders the dialog. */
function ownsPanel(info, state) {
  if (!state || state.owner == null) {
    return false
  }

  const token = hostToken(info)

  return token !== 0 && state.owner === token && matchesPanel(info, state)
}

function insertTarget(info) {
  // `null` would route to the active composer, which in a split can be another
  // pane's input; `'new'` addresses the fresh draft itself.
  return (info && (info.sessionId || info.storedSessionId)) || 'new'
}

const MUTED = { color: 'var(--ui-text-tertiary)' }

/** One command chip: label only, tinted from its palette colour, prompt in the
 *  hover tooltip (the stylesheet reads the inline --veneer-qc-* vars). */
function chipNode(command, onPick, key) {
  return jsx(
    Tip,
    {
      label: jsx('span', {
        style: {
          display: 'block',
          maxWidth: '24rem',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word'
        },
        children: command.prompt
      }),
      boundary: 'viewport',
      children: jsx(Button, {
        size: 'sm',
        type: 'button',
        variant: 'chip',
        'data-veneer-qc-chip': '',
        style: chipStyle(command.color),
        onClick: () => onPick(command),
        children: command.label
      })
    },
    key
  )
}

function QuickCommandsPanel() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`${I18N_NS}.${key}`, ...args)
  const state = useValue($panel)
  const current = useValue($prefs)
  const info = useComposerSession()
  const target = insertTarget(info)
  const token = hostToken(info)
  const open = ownsPanel(info, state)

  // Claim an unowned request: the first matching host to commit takes it, so
  // even two panes showing the same session or draft render one dialog.
  useEffect(() => {
    if (!state || state.owner != null) {
      return
    }

    const current = $panel.get()

    if (current && current.owner == null && matchesPanel(info, current)) {
      $panel.set({ ...current, owner: token })
    }
  }, [info, state, token])

  // Only the owning host closes the panel when it changes target or unmounts;
  // an unrelated composer switching or leaving leaves the open panel alone.
  useEffect(() => {
    return () => {
      const current = $panel.get()

      if (current && current.owner != null && current.owner === token) {
        $panel.set(null)
      }
    }
  }, [token, target])

  if (!open) {
    return null
  }

  const commands = (current && current.commands) || []

  const close = () => $panel.set(null)

  const apply = command => {
    close()

    const prompt = command && typeof command.prompt === 'string' ? command.prompt : ''
    const composer = host && host.composer
    const notifyError = () => host.notify({ kind: 'error', message: t('insertFailed') })

    if (!composer || typeof composer.insertText !== 'function' || !prompt.trim()) {
      notifyError()

      return
    }

    let result = false

    try {
      result = composer.insertText(target, prompt, { mode: 'block' })
    } catch {
      notifyError()

      return
    }

    Promise.resolve(result).then(
      applied => {
        if (!applied) {
          notifyError()
        }
      },
      notifyError
    )
  }

  return jsx(Dialog, {
    open: true,
    onOpenChange: next => {
      if (!next) {
        close()
      }
    },
    children: jsxs(DialogContent, {
      className: 'max-w-md',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: t('dialogTitle') }),
            jsx(DialogDescription, { children: t('dialogDesc') })
          ]
        }),
        commands.length
          ? jsx('div', {
              className: 'flex flex-col gap-3',
              children: groupCommands(commands).map((group, groupIndex) =>
                jsxs(
                  'div',
                  {
                    className: 'flex flex-col gap-2',
                    children: [
                      group.category
                        ? jsx('div', { className: 'text-xs font-medium', style: MUTED, children: group.category })
                        : null,
                      jsx('div', {
                        className: 'flex flex-wrap gap-2',
                        children: group.items.map((command, index) =>
                          chipNode(command, apply, `${groupIndex}:${index}`)
                        )
                      })
                    ]
                  },
                  `${groupIndex}:${group.category}`
                )
              )
            })
          : jsx('div', { className: 'px-1 py-2 text-xs', style: MUTED, children: t('empty') })
      ]
    })
  })
}

// ── settings page ─────────────────────────────────────────────────────────
// A local draft written on Save: a half-typed row must not land in the panel.

function SettingsPage() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`${I18N_NS}.${key}`, ...args)
  const saved = useValue($prefs)
  const [draft, setDraft] = useState(() => readPrefsFrom(saved))
  // One row expanded at a time; every row starts collapsed to a single line.
  const [editing, setEditing] = useState(null)

  const update = (index, field, value) =>
    setDraft(previous => ({
      ...previous,
      commands: previous.commands.map((row, at) => (at === index ? { ...row, [field]: value } : row))
    }))

  const add = () => {
    if (draft.commands.length >= MAX_COMMANDS) {
      return
    }

    setEditing(draft.commands.length)
    setDraft(previous =>
      previous.commands.length >= MAX_COMMANDS
        ? previous
        : { ...previous, commands: [...previous.commands, { label: '', prompt: '', category: '', color: 'neutral' }] }
    )
  }

  const remove = index => {
    setEditing(current =>
      current === null ? null : current === index ? null : current > index ? current - 1 : current
    )
    setDraft(previous => ({
      ...previous,
      commands: previous.commands.filter((_, at) => at !== index)
    }))
  }

  const paletteOf = color => (hasOwn(CHIP_COLORS, color) ? CHIP_COLORS[color] : CHIP_COLORS.neutral)

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      ...draft.commands.map((row, index) => {
        const expanded = editing === index

        return jsxs(
          'div',
          {
            className: 'flex flex-col gap-1',
            style: { paddingTop: 6, borderTop: '1px solid var(--ui-stroke-tertiary)' },
            children: expanded
              ? [
                  jsxs('div', {
                    className: 'flex gap-2',
                    children: [
                      jsx(Input, {
                        value: row.label,
                        maxLength: LABEL_MAX,
                        placeholder: t('settings.labelPlaceholder'),
                        style: { flex: 1, minWidth: 0 },
                        onChange: event => update(index, 'label', event.target.value)
                      }),
                      jsx(Button, {
                        size: 'sm',
                        variant: 'secondary',
                        onClick: () => remove(index),
                        children: t('settings.remove')
                      })
                    ]
                  }),
                  jsxs('div', {
                    className: 'flex gap-2',
                    children: [
                      jsx(Input, {
                        value: row.category || '',
                        maxLength: CATEGORY_MAX,
                        placeholder: t('settings.categoryPlaceholder'),
                        style: { flex: 1, minWidth: 0 },
                        onChange: event => update(index, 'category', event.target.value)
                      }),
                      jsxs(Select, {
                        value: hasOwn(CHIP_COLORS, row.color) ? row.color : 'neutral',
                        onValueChange: value => update(index, 'color', value),
                        children: [
                          jsx(SelectTrigger, { style: { width: '9rem' }, children: jsx(SelectValue, {}) }),
                          jsx(SelectContent, {
                            children: CHIP_COLOR_KEYS.map(key =>
                              jsx(SelectItem, { value: key, children: t(`settings.colors.${key}`) }, key)
                            )
                          })
                        ]
                      })
                    ]
                  }),
                  jsx(Textarea, {
                    value: row.prompt,
                    maxLength: PROMPT_MAX,
                    placeholder: t('settings.promptPlaceholder'),
                    rows: 2,
                    onChange: event => update(index, 'prompt', event.target.value)
                  }),
                  jsx(Button, {
                    size: 'sm',
                    variant: 'secondary',
                    onClick: () => setEditing(null),
                    children: t('settings.done')
                  })
                ]
              : [
                  jsxs('div', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx('span', {
                        style: {
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: paletteOf(row.color).fg,
                          flex: 'none'
                        }
                      }),
                      jsx('span', {
                        className: 'text-xs font-medium',
                        style: {
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        },
                        children: row.label || t('settings.untitled')
                      }),
                      row.category
                        ? jsx('span', { className: 'text-xs', style: MUTED, children: row.category })
                        : null,
                      jsx(Button, {
                        size: 'sm',
                        variant: 'secondary',
                        onClick: () => setEditing(index),
                        children: t('settings.edit')
                      }),
                      jsx(Button, {
                        size: 'sm',
                        variant: 'secondary',
                        onClick: () => remove(index),
                        children: t('settings.remove')
                      })
                    ]
                  })
                ]
          },
          index
        )
      }),
      jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx(Button, {
            size: 'sm',
            variant: 'secondary',
            disabled: draft.commands.length >= MAX_COMMANDS,
            onClick: add,
            children: t('settings.add')
          }),
          jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.limit', MAX_COMMANDS) })
        ]
      }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.droppedHint') }),
      jsxs('div', {
        className: 'flex gap-2 pt-1',
        children: [
          jsx(Button, {
            size: 'sm',
            onClick: () => {
              setDraft(savePrefs(draft))
              setEditing(null)
              host.notify({ kind: 'success', message: t('toast.saved') })
            },
            children: t('button.save')
          }),
          jsx(Button, {
            size: 'sm',
            variant: 'secondary',
            onClick: () => {
              setDraft(savePrefs(PREF_DEFAULTS))
              setEditing(null)
            },
            children: t('button.reset')
          })
        ]
      })
    ]
  })
}

// ── registration ──────────────────────────────────────────────────────────

let offProvider = null

export default {
  id: ID,
  name: 'Quick commands',
  description:
    'Adds a configurable Quick commands panel to the composer + menu — Settings ▸ Plugins ▸ Veneer.',
  messages: MESSAGES,
  settings: SettingsPage,
  register(ctx) {
    store = ctx.storage
    $prefs.set(readPrefs())
    $panel.set(null)

    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    // One element id, content rewritten on every register(): a hot reload
    // replaces the rule set in place instead of stacking a second <style>.
    let style = null

    if (typeof document !== 'undefined' && document.head) {
      style = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null

      if (!style && typeof document.createElement === 'function') {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }

      if (style) {
        style.textContent = CSS
      }
    }

    if (typeof ctx.register !== 'function') {
      return
    }

    // Re-register the row when the locale flips: the contribution's label is a
    // plain string read at registration, so it cannot follow a later switch.
    const mountProvider = () => {
      if (typeof offProvider === 'function') {
        offProvider()
      }

      offProvider = ctx.register({
        id: ID,
        area: 'composer.attachments',
        order: 100,
        data: {
          label: translate('menuLabel'),
          icon: 'zap',
          run: () => openPanel()
        }
      })
    }

    mountProvider()

    const offHost = ctx.register({
      id: `${ID}-panel`,
      area: 'composer.top',
      order: 900,
      render: () => jsx(QuickCommandsPanel, {})
    })

    let offLocale = null

    if (ctx.i18n && typeof ctx.i18n.onLocaleChange === 'function') {
      offLocale = ctx.i18n.onLocaleChange(() => mountProvider())
    }

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        if (typeof offLocale === 'function') {
          offLocale()
        }

        if (typeof offProvider === 'function') {
          offProvider()
        }

        offProvider = null
        offHost()
        $panel.set(null)

        if (style && typeof style.remove === 'function') {
          style.remove()
        }
      })
    }
  }
}
