/**
 * quick-commands — a 「快捷指令」 button right of the composer's "+" that opens a
 * same-width command panel OUTSIDE the composer card, directly above it;
 * clicking a command drops its `@tool:<label>` ref token into that composer's
 * draft, which the app hydrates into a native ref chip showing the command's
 * label, and a composer.middleware contribution expands every configured
 * `@tool:<label>` ref back into its prompt right before the message is sent.
 *
 * Everything lives on the DOM seam: the SDK has no render slot outside the
 * composer card (composer.top is inside the card and clipped; composer.leading
 * / actions force the Portal two-row layout), so the module injects
 *   1. one button right after the "+" attach trigger inside each composer's
 *      `composer-leading-actions` lane (`.codicon-add` identifies the trigger
 *      in both shells), and
 *   2. one panel element as the first child of that composer's
 *      `composer-above` strip — the dock's own in-flow row above the card, so
 *      it shares the card's width, grows the dock upward, and needs no
 *      measuring or absolute positioning.
 * A childList observer on document.body re-scans for newly mounted chats.
 * DOM reach is deliberate: these are the only seams that keep the composer's
 * geometry untouched.
 *
 * The panel lists commands as tinted chips (label only; the prompt is the
 * `::after` hover tooltip) in settings order, wrapping into 2, 3… rows when a
 * row fills up (the dock's in-flow row grows upward; no fixed height, no
 * scrolling), with the close button at the right. Picking one reads that
 * composer's live draft (`host.composer.getDraft`), then writes it back with
 * the chip token as its last paragraph (`host.composer.setDraft`; block mode
 * appends after a blank line) — addressing the focused runtime session
 * recorded at button-click time, or `'new'` for a fresh draft (`null` would
 * route to whichever composer is active). The token is a `@tool:` reference
 * carrying the command's label (`@tool:执行`, quoted when the label holds
 * whitespace), which the core composer hydrates into a native ref chip whose
 * text is that label — no backend command is registered and the chip shows
 * the command's own (Chinese) label. The trailing space matters: a ref value
 * is `\S+`, so typing straight after the chip without a separator would fuse
 * into another value and send the raw ref. A `composer.middleware`
 * contribution then rewrites every `@tool:` ref whose value matches a
 * configured label to that command's prompt. Labels are the chip identity, so
 * a duplicate label row is dropped on save. The panel plays a 140 ms rise-in
 * animation (disabled under prefers-reduced-motion).
 *
 * A command can also be bound to a slash action (the `skill` field: a skill as
 * `commands.catalog`'s `skills` lists them, or a built-in free-text command:
 * `/plan` `/init` `/learn` `/moa` `/blueprint` plus `/btw` `/bg` `/refine`
 * and `/review`; the settings page's 关联技能 select picks it). The backend only treats a slash as a skill
 * or prompt-command invocation when it opens the message (`/name <instruction>`),
 * so the same expansion hoists the bound command(s) to the very front of the
 * text — `/a /b <rest>` for several, capped at the backend's stacked-skill
 * limit — unless the text already starts with `/` (the user's own slash command
 * wins and the binding is ignored for that send). A bound command the current
 * catalog no longer offers is skipped (the prompt still expands), so
 * uninstalling a skill never turns the message into an unknown-command reply.
 *
 * Commands are edited on the Veneer settings page (Settings ▸ Plugins ▸
 * Veneer, under this module's switch) and stored in `commands.prefs`. The
 * reader coerces every field (label, prompt, palette colour, skill): a
 * hand-edited record cannot poison the panel, and an empty list is
 * a real value ("no commands"), never a fallback to the defaults. A record
 * stamped by an older build is migrated once: rows still carrying a shipped
 * skill-bound default's exact skill + prompt lose that prompt, then the
 * shipped defaults the record predates (a label it does not hold yet) are
 * added in DEFAULT_COMMANDS order — rows the user edited or added keep
 * their own fields and follow at the end. The settings page's 补齐默认 button
 * runs that same top-up on the edited list on demand (nothing removed).
 *
 * Plain ESM; only react / react/jsx-runtime / @hermes/plugin-sdk resolve.
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import {
  atom,
  Button,
  COMPOSER_AREAS,
  host,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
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
const SKILL_MAX = 64
/** The backend's stacked `/a /b …` skill limit (agent.skill_commands._MAX_STACKED_SKILLS). */
const MAX_HOISTED_SKILLS = 5
/** How long a fetched slash-skill list is trusted before a panel/reopen refetches. */
const SKILLS_TTL_MS = 60_000
/** Select value standing for "no skill bound" (a slug is never empty). */
const NO_SKILL = '__none__'

/** One `@tool:` ref token as the composer's own ref pattern writes it. */
const TOOL_REF_RE = /@tool:(`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|\S+)/g

/** Literal code regions: fenced blocks (``` / ~~~, 3+ chars) and `inline code` spans.
 *  A ref written inside one of these is example text, not a command. */
const CODE_REGION_RE = new RegExp(
  // A closing fence is the same char as the opening one and AT LEAST as long
  // (\1 is the opening run, \2 its char): a longer ````` closes a ```` block.
  '^[ \\t]{0,3}(([`~])\\2{2,})[^\\n]*(?:\\n[\\s\\S]*?(?:^[ \\t]{0,3}\\1\\2*[ \\t]*(?=\\n|$)|(?![\\s\\S])))?' +
  '|(`+)[\\s\\S]*?\\3',
  'gm'
)

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'veneer-commands-css'

/** Injected <style> (unlayered, so it outranks the app's layered utilities).
 *  Everything reads the app's own tokens so both themes hold. */
const CSS = [
  '[data-veneer-qc-btn] {',
  '  display: inline-flex;',
  '  align-items: center;',
  '  justify-content: center;',
  '  width: 1.75rem;',
  '  height: 1.75rem;',
  '  flex: none;',
  '  padding: 0;',
  '  border: 0;',
  '  border-radius: 4px;',
  '  background: transparent;',
  '  color: var(--ui-text-secondary);',
  '  cursor: pointer;',
  '}',
  '[data-veneer-qc-btn]:hover,',
  '[data-veneer-qc-btn][data-open],',
  '[data-veneer-qc-btn]:focus-visible {',
  '  background: var(--chrome-action-hover);',
  '  color: var(--ui-text-primary);',
  '}',
  '[data-veneer-qc-btn] svg {',
  '  display: block;',
  '}',
  '[data-veneer-qc-panel] {',
  '  display: flex;',
  '  align-items: center;',
  '  gap: 8px;',
  '  box-sizing: border-box;',
  '  width: 100%;',
  '  flex: none;',
  '  padding: 6px 8px;',
  '  border: 1px solid var(--ui-stroke-tertiary);',
  '  border-radius: 10px;',
  '  background: color-mix(in srgb, var(--dt-card) 78%, transparent);',
  '  animation: veneer-qc-in 140ms cubic-bezier(0.16, 1, 0.3, 1);',
  '  transform-origin: bottom center;',
  '}',
  '@keyframes veneer-qc-in {',
  '  from {',
  '    opacity: 0;',
  '    transform: translateY(4px) scale(0.985);',
  '  }',
  '  to {',
  '    opacity: 1;',
  '    transform: translateY(0) scale(1);',
  '  }',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  '  [data-veneer-qc-panel] {',
  '    animation: none;',
  '  }',
  '}',
  '[data-veneer-qc-lane] {',
  '  display: flex;',
  '  flex-wrap: wrap;',
  '  align-items: center;',
  '  align-content: center;',
  '  gap: 6px 8px;',
  '  flex: 1;',
  '  min-width: 0;',
  '}',
  '[data-veneer-qc-empty] {',
  '  font-size: 0.75rem;',
  '  color: var(--ui-text-tertiary);',
  '}',
  '[data-veneer-qc-close] {',
  '  flex: none;',
  '  padding: 4px 6px;',
  '  border: 0;',
  '  border-radius: 4px;',
  '  background: transparent;',
  '  color: var(--ui-text-secondary);',
  '  font-family: inherit;',
  '  font-size: 0.75rem;',
  '  line-height: 1rem;',
  '  cursor: pointer;',
  '}',
  '[data-veneer-qc-close]:hover,',
  '[data-veneer-qc-close]:focus-visible {',
  '  background: var(--chrome-action-hover);',
  '  color: var(--ui-text-primary);',
  '}',
  '[data-veneer-qc-chip] {',
  '  position: relative;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  flex: none;',
  '  padding: 4px 10px;',
  '  border: 0;',
  '  border-radius: 5px;',
  '  font-family: inherit;',
  '  font-size: 0.75rem;',
  '  font-weight: 500;',
  '  line-height: 1rem;',
  '  white-space: nowrap;',
  '  cursor: pointer;',
  '  background-color: var(--veneer-qc-bg);',
  '  color: var(--veneer-qc-fg);',
  '}',
  '[data-veneer-qc-chip]:hover,',
  '[data-veneer-qc-chip]:focus-visible {',
  '  background-color: var(--veneer-qc-hover);',
  '  color: var(--veneer-qc-fg);',
  '}',
  '[data-veneer-qc-chip]::after {',
  '  content: attr(data-prompt);',
  '  position: absolute;',
  '  left: 50%;',
  '  bottom: calc(100% + 6px);',
  '  transform: translateX(-50%);',
  '  z-index: 50;',
  '  display: none;',
  '  width: max-content;',
  '  max-width: 22rem;',
  '  padding: 6px 8px;',
  '  border: 1px solid var(--ui-stroke-tertiary);',
  '  border-radius: 6px;',
  '  background: var(--ui-bg-quaternary);',
  '  color: var(--ui-text-primary);',
  '  font-size: 0.75rem;',
  '  font-weight: 400;',
  '  line-height: 1.35;',
  '  white-space: pre-wrap;',
  '  word-break: break-word;',
  '  pointer-events: none;',
  '  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);',
  '}',
  '[data-veneer-qc-chip]:hover::after,',
  '[data-veneer-qc-chip]:focus-visible::after {',
  '  display: block;',
  '}',
  '@media (prefers-reduced-motion: no-preference) {',
  '  [data-veneer-qc-btn], [data-veneer-qc-close], [data-veneer-qc-chip] {',
  '    transition: background-color 110ms ease-out, color 110ms ease-out, scale 100ms ease-out;',
  '  }',
  '  [data-veneer-qc-btn]:active, [data-veneer-qc-close]:active, [data-veneer-qc-chip]:active {',
  '    scale: 0.97;',
  '  }',
  '  @keyframes veneer-qc-tip-in { from { opacity: 0; translate: 0 2px; } }',
  '  [data-veneer-qc-chip]:hover::after {',
  '    animation: veneer-qc-tip-in 100ms ease-out 90ms backwards;',
  '  }',
  '}'
].join('\n')

/** Chip tint: the stylesheet reads these vars, so hover can repaint. */
const tone = hue => ({
  bg: `color-mix(in srgb, ${hue} 16%, transparent)`,
  fg: `color-mix(in srgb, ${hue} 62%, var(--ui-text-primary))`,
  hover: `color-mix(in srgb, ${hue} 28%, transparent)`
})

/** Cursor composer mode palette: each tint is named after the mode whose
 *  semantic colour it borrows — Ask = green, Plan = yellow, Debug = red,
 *  Spec = cyan, Multitask = purple, Background = magenta, Agent = neutral. */
const CHIP_COLORS = {
  neutral: {
    bg: 'var(--ui-bg-quaternary)',
    fg: 'var(--ui-text-primary)',
    hover: 'var(--chrome-action-hover)'
  },
  ask: tone('#22c55e'),
  plan: tone('#eab308'),
  debug: tone('#ef4444'),
  spec: tone('#06b6d4'),
  multitask: tone('#a855f7'),
  background: tone('#ec4899')
}

/** The old hue-name palette, mapped onto the nearest mode tint so saved
 *  commands keep a colour after the switch. */
const LEGACY_COLORS = {
  blue: 'ask',
  green: 'ask',
  amber: 'plan',
  purple: 'multitask',
  red: 'debug',
  cyan: 'spec',
  pink: 'background'
}

const CHIP_COLOR_KEYS = Object.keys(CHIP_COLORS)

/** A command bound to a slash skill/command expands to that bare slash on send
 *  (prompt stays empty by default; the user may still type one in settings). */
const DEFAULT_COMMANDS = [
  { label: '执行', prompt: '执行', color: 'neutral' },
  { label: '继续', prompt: '继续。', color: 'neutral' },
  { label: '修复', prompt: '', color: 'debug', skill: 'systematic-debugging' },
  { label: '旁问', prompt: '', color: 'ask', skill: 'btw' },
  { label: '计划', prompt: '', color: 'plan', skill: 'plan' },
  { label: '评审', prompt: '', color: 'plan', skill: 'requesting-code-review' },
  { label: '审查', prompt: '', color: 'plan', skill: 'review' },
  { label: '确认问题', prompt: '逐条核验 reviewer 给出的意见是否真的存在，给出证据，不成立就说明；只确认，不要修改。', color: 'debug' },
  { label: '精简', prompt: '', color: 'spec', skill: 'simplify-code' },
  { label: '复盘', prompt: '', color: 'spec', skill: 'refine' },
  { label: '盘点', prompt: '', color: 'spec', skill: 'codebase-inspection' },
  { label: '问答', prompt: '只读回答，不做修改：', color: 'ask' },
  { label: '修改', prompt: '按下面说的修改：', color: 'neutral' },
  { label: '初始化', prompt: '', color: 'neutral', skill: 'init' },
  { label: '后台', prompt: '', color: 'background', skill: 'bg' },
  { label: '提交并推送', prompt: '提交并推送当前对话修改/增加/删除的文件。', color: 'neutral' }
]

/** Defaults carry the same shape a saved row normalizes to (an empty `skill`). */
const PREF_DEFAULTS = {
  commands: DEFAULT_COMMANDS.map(command => normalizeCommand({ ...command })).filter(Boolean)
}

const MESSAGES = {
  zh: {
    menuLabel: '快捷指令',
    close: '关闭',
    empty: '还没有快捷指令。到 Settings ▸ Plugins ▸ Veneer 里添加。',
    insertFailed: '没能插入输入框，请再试一次',
    settings: {
      intro:
        '配置输入框旁「快捷指令」按钮打开的面板中的指令。名称不能为空；提示词和关联技能至少填一个，两者都空的条目不会保存。点一条指令把同名标签（如 执行）插进输入框，发送时展开成提示词；关联了技能时再把 / 技能名 放到消息最前面。',
      labelPlaceholder: '名称，例如：执行',
      promptPlaceholder: '发送时展开的提示词',
      noSkill: '不使用技能 / 命令',
      skillHint: '关联技能或内置命令（如 /plan）：发送时把 /名称 放到消息最前面，提示词就是给它的指令；消息本身以 / 开头时不加。',
      add: '添加指令',
      edit: '编辑',
      done: '完成',
      untitled: '未命名',
      remove: '删除',
      limit: n => `最多 ${n} 条，补齐默认只使用剩余名额`,
      droppedHint: '标签显示的就是这里填的名称，名称须唯一；点击后输入框里出现同名标签，发送时标签替换为该条提示词。保存时名称为空、提示词与技能都为空、名称重复的行会被丢弃；面板按颜色分组横排（色板顺序），同色内按下方顺序。',
      colors: {
        neutral: '默认（Agent，无色）',
        ask: 'Ask（绿）',
        plan: 'Plan（黄）',
        debug: 'Debug（红）',
        spec: 'Spec（青）',
        multitask: 'Multitask（紫）',
        background: 'Background（品红）'
      }
    },
    button: { save: '保存', fill: '补齐默认', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    menuLabel: 'Quick commands',
    close: 'Close',
    empty: 'No quick commands yet. Add them in Settings ▸ Plugins ▸ Veneer.',
    insertFailed: 'Could not insert into the input — try again',
    settings: {
      intro:
        'Configure the commands offered by the Quick commands button beside the composer. A command needs a name and either a prompt or a bound skill to be saved. Picking one drops a chip showing its own name into the input; the prompt replaces it on send, and a bound skill is hoisted in front of the message as /skill-name.',
      labelPlaceholder: 'Name, e.g. Run',
      promptPlaceholder: 'Prompt the chip expands to on send',
      noSkill: 'No skill or command',
      skillHint: 'Bound skill or built-in command (e.g. /plan): on send /name goes in front of the message and the prompt becomes its instruction; skipped when the message already starts with a slash.',
      add: 'Add command',
      edit: 'Edit',
      done: 'Done',
      untitled: 'Untitled',
      remove: 'Remove',
      limit: n => `Up to ${n}. Missing defaults only fill available slots.`,
      droppedHint: 'The chip shows this name, so names must be unique; picking one drops a chip by that name into the input and the prompt replaces it on send. Rows with an empty name, no prompt and no skill, or a duplicate name are dropped when saving; the panel groups the list below by colour (palette order), keeping this order inside one colour.',
      colors: {
        neutral: 'Default (Agent, no tint)',
        ask: 'Ask (green)',
        plan: 'Plan (yellow)',
        debug: 'Debug (red)',
        spec: 'Spec (cyan)',
        multitask: 'Multitask (purple)',
        background: 'Background (magenta)'
      }
    },
    button: { save: 'Save', fill: 'Add missing defaults', reset: 'Reset' },
    toast: { saved: 'Saved' }
  }
}

const FALLBACK_STRINGS = {
  menuLabel: '快捷指令',
  close: '关闭',
  empty: '还没有快捷指令。到 Settings ▸ Plugins ▸ Veneer 里添加。',
  insertFailed: '没能插入输入框，请再试一次'
}

let i18nRef = null
let i18nOwner = null

/** Static DOM copy has no React hook: use the module translator. */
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

  const lang =
    typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.getAttribute === 'function'
      ? String(document.documentElement.getAttribute('lang') || '')
      : ''
  const bundle = lang && !/^zh/i.test(lang) ? MESSAGES.en : FALLBACK_STRINGS

  return bundle[key] || FALLBACK_STRINGS[key] || key
}

// ── preferences (ctx.storage) ────────────────────────────────────────────

let store = null

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** The one canonical form of a command label: whitespace squeezed to single
 *  spaces (the composer's ref value and the chip token are compared in this
 *  form), and a label that holds whitespace AND every quote style the `@tool:`
 *  ref grammar can quote with cannot be written as a ref at all, so its quotes
 *  and spaces are dropped instead of minting a token no `\S+` value can carry. */
function labelText(raw) {
  const value = String(raw == null ? '' : raw)
    .replace(/\s+/g, ' ')
    .trim()

  return /\s/.test(value) && ['`', '"', "'"].every(quote => value.includes(quote))
    ? value.replace(/[`"']/g, '').replace(/\s+/g, '')
    : value
}

/** A bound skill slug: the slash command exactly as `commands.catalog` spells
 *  it, minus the leading `/`. Whitespace cannot ride in a slash command, and a
 *  value that is all slashes is nothing. */
function skillText(raw) {
  if (typeof raw !== 'string') {
    return ''
  }

  const value = raw.trim().replace(/^\/+/, '')

  return !value || /\s/.test(value) ? '' : value.slice(0, SKILL_MAX)
}

function normalizeCommand(raw) {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const label = typeof raw.label === 'string' ? labelText(raw.label).slice(0, LABEL_MAX).trimEnd() : ''
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, PROMPT_MAX) : ''
  const skill = skillText(raw.skill)
  const rawColor = typeof raw.color === 'string' ? raw.color : ''
  const color = hasOwn(CHIP_COLORS, rawColor)
    ? rawColor
    : hasOwn(LEGACY_COLORS, rawColor)
      ? LEGACY_COLORS[rawColor]
      : 'neutral'

  // A skill-bound command may leave the prompt empty: that is a bare `/skill`
  // invocation, a real thing to ask for.
  return label && (prompt || skill) ? { label, prompt, color, skill } : null
}

function normalizeCommands(value) {
  // A missing / non-array field is "not configured yet" → defaults. An EMPTY
  // array is a real value (the user removed every command) and stays empty.
  if (!Array.isArray(value)) {
    return PREF_DEFAULTS.commands.map(command => ({ ...command }))
  }

  const out = []
  const taken = new Set()

  for (const raw of value) {
    const command = normalizeCommand(raw)

    if (!command) {
      continue
    }

    // The chip carries the label, so a duplicate label is a broken row.
    if (taken.has(command.label)) {
      continue
    }

    taken.add(command.label)
    out.push(command)

    if (out.length >= MAX_COMMANDS) {
      break
    }
  }

  return out
}

/** Legacy default prompts that shipped paired with the skill-bound defaults,
 *  keyed by label → [skill, prompt]. A stored row still carrying that exact pair
 *  was never touched by the user, so its prompt is cleared once (see
 *  `PROMPT_DEFAULTS_VERSION`); a hand-edited prompt or a rebound skill is kept. */
const LEGACY_BOUND_PROMPTS = {
  修复: ['systematic-debugging', '修复这个问题。'],
  旁问: ['btw', '就上面的内容问一句：'],
  计划: ['plan', '先出一份实施计划，不要动代码。'],
  评审: ['requesting-code-review', '评审一下当前改动。'],
  精简: ['simplify-code', '精简最近的代码改动。'],
  复盘: ['refine', '复盘这次对话，把经验写进记忆和技能。'],
  盘点: ['codebase-inspection', '盘点这个仓库的代码量与依赖。'],
  初始化: ['init', '扫描这个仓库，生成 AGENTS.md。'],
  后台: ['bg', '在后台会话里处理这个任务：']
}

/** Stored-prefs version stamped into the record: 2 = skill-bound defaults carry
 *  an empty prompt and the legacy paired prompts have been cleared; 3 = the
 *  shipped defaults the record predates have been added. */
const PROMPT_DEFAULTS_VERSION = 3

/** One-shot migration: clear the prompt of a row that still holds a legacy
 *  default (label + skill + prompt all as shipped). */
function migrateBoundPrompts(commands) {
  return commands.map(command => {
    const legacy = hasOwn(LEGACY_BOUND_PROMPTS, command.label) ? LEGACY_BOUND_PROMPTS[command.label] : null

    return legacy && command.skill === legacy[0] && command.prompt === legacy[1]
      ? { ...command, prompt: '' }
      : command
  })
}

/** Reserve a slot for every existing, normalized row before adding defaults.
 *  Truncating the final list instead would silently drop custom commands. */
function migrateAddedDefaults(commands) {
  const kept = new Map(commands.map(command => [command.label, command]))
  const merged = []
  let available = MAX_COMMANDS - kept.size

  for (const command of PREF_DEFAULTS.commands) {
    if (kept.has(command.label)) {
      merged.push(kept.get(command.label))
      kept.delete(command.label)
    } else if (available > 0) {
      merged.push({ ...command })
      available--
    }
  }

  return [...merged, ...kept.values()]
}

function readPrefsFrom(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const version = Number.isInteger(source.promptDefaults) ? source.promptDefaults : 0
  let commands = normalizeCommands(source.commands)

  // A version 2 user may have deliberately typed the old prompt back in.
  if (version < 2) {
    commands = migrateBoundPrompts(commands)
  }

  if (version < 3 && commands.length) {
    commands = migrateAddedDefaults(commands)
  }

  return { commands, promptDefaults: Math.max(version, PROMPT_DEFAULTS_VERSION) }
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

/** The `@tool:` ref a picked command drops into the draft: its label, quoted
 *  the way the composer's ref pattern reads a value that holds whitespace. */
function chipToken(label) {
  const value = labelText(label)

  if (!value) {
    return ''
  }

  // labelText leaves a whitespace label without at least one quote style, so
  // the quoted value never contains a separator the `\S+` reader would cut at.
  const quote = /\s/.test(value) ? ['`', '"', "'"].find(mark => !value.includes(mark)) || '' : ''

  return `@tool:${quote}${value}${quote}`
}

/** The label an `@tool:` ref value carries (unquoted, whitespace squeezed). */
function refLabel(raw) {
  let value = String(raw || '').trim()

  const first = value[0]

  if ((first === '`' || first === '"' || first === "'") && value.length > 1 && value.endsWith(first)) {
    value = value.slice(1, -1)
  }

  return value.replace(/\s+/g, ' ').trim()
}

// ── slash skill catalog (commands.catalog) ────────────────────────────────
// A command can bind a slash action: a skill (`commands.catalog`'s `skills`)
// or a built-in prompt command (gateway `_PROMPT_COMMANDS` — `/plan` and
// friends, which run the agent on their own text and are not skills). The
// backend expands `/skill-name <instruction>` into the skill's body, but only
// when the slash opens the message, so the middleware below hoists the bound
// slash in front of the text. The list here is the same vocabulary the
// composer's `/` popover reads, so a picked value is spelled exactly like the
// slash command the gateway resolves.

/** Built-in slash commands that take free text as their instruction, so a
 *  command can bind them and the middleware can hoist `/name <prompt>`: the
 *  gateway's `_PROMPT_COMMANDS` (plan / init / learn / moa / blueprint) plus
 *  the free-text commands the desktop or gateway run on their arguments
 *  (btw / bg / refine / review). Offered only when the catalog lists them. Not skills:
 *  no SKILL.md, no skill name on the wire. */
const BINDABLE_SLASH_COMMANDS = ['bg', 'blueprint', 'btw', 'init', 'learn', 'moa', 'plan', 'refine', 'review']

/** `{ loaded, items: [{ slug, description, kind }] }` — `kind` is `'skill'` or
 *  `'command'` (a built-in prompt command). `loaded` gates the expansion
 *  check: before the first catalog answer nothing is known, so a saved binding
 *  is used as saved rather than being dropped as unknown. */
const $skills = atom({ loaded: false, items: [] })

let skillsFetchedAt = 0
let skillsInFlight = null

/** `{ skills: { '/name': { usage, origin } }, pairs: [['/name', 'description']] }`
 *  → `[{ slug, description, kind }]` (no leading slash, duplicates dropped):
 *  every offered skill, then the built-in prompt commands the catalog lists. */
function parseSkillCatalog(payload) {
  const map = payload && payload.skills && typeof payload.skills === 'object' ? payload.skills : {}
  const descriptions = new Map()

  if (payload && Array.isArray(payload.pairs)) {
    for (const pair of payload.pairs) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        descriptions.set(pair[0], pair[1])
      }
    }
  }

  const items = []
  const seen = new Set()

  for (const key of Object.keys(map)) {
    const slug = skillText(key)

    if (!slug || seen.has(slug)) {
      continue
    }

    seen.add(slug)
    items.push({ slug, description: descriptions.get(key) || '', kind: 'skill' })
  }

  for (const slug of BINDABLE_SLASH_COMMANDS) {
    if (seen.has(slug) || !descriptions.has(`/${slug}`)) {
      continue
    }

    seen.add(slug)
    items.push({ slug, description: descriptions.get(`/${slug}`) || '', kind: 'command' })
  }

  return items
}

/** Best-effort: one fetch in flight at a time, an answer trusted for
 *  SKILLS_TTL_MS. A failed request keeps the previous list (or `loaded: false`). */
function refreshSkills(force) {
  if (moduleDisposed || !host || typeof host.request !== 'function' || skillsInFlight) {
    return
  }

  if (!force && skillsFetchedAt && Date.now() - skillsFetchedAt < SKILLS_TTL_MS) {
    return
  }

  const pending = Promise.resolve()
    .then(() => skillsInFlight === pending ? host.request('commands.catalog', {}) : null)
    .then(payload => {
      // An old request can finish after the module was disabled and restarted.
      // A missing catalog is also different from a valid, empty catalog.
      if (skillsInFlight !== pending || (!payload?.skills && !Array.isArray(payload?.pairs))) {
        return
      }

      $skills.set({ loaded: true, items: parseSkillCatalog(payload) })
      skillsFetchedAt = Date.now()
    })
    .catch(error => {
      if (skillsInFlight === pending) {
        console.warn('[veneer] commands skill catalog', error instanceof Error ? error.message : error)
      }
    })
    .then(() => {
      if (skillsInFlight === pending) {
        skillsInFlight = null
      }
    })

  skillsInFlight = pending
}

/** Whether a bound skill may be hoisted: always before the first catalog answer,
 *  afterwards only while the catalog still offers it — an uninstalled skill
 *  falls back to the bare prompt instead of becoming an unknown slash reply. */
function skillUsable(slug) {
  const current = $skills.get()

  if (!current || !current.loaded) {
    return true
  }

  return (current.items || []).some(item => item.slug === slug)
}

/** Rewrite every `@tool:` ref whose value is a configured label to that
 *  command's prompt, and hoist the skill(s) bound to those commands in front of
 *  the message as `/a /b ` (the backend reads a skill slash only at the head,
 *  up to MAX_HOISTED_SKILLS stacked ones). Runs on the composer's own middleware
 *  seam, before slash routing; refs of any other kind pass through untouched.
 *  Fenced blocks and inline code spans stay literal, and a message that already
 *  starts with `/` keeps its own slash command (no skill prefix is added). */
function expandTokens(text) {
  if (typeof text !== 'string' || !text.includes('@tool:')) {
    return text
  }

  const current = $prefs.get()
  const commands = (current && current.commands) || []

  if (!commands.length) {
    return text
  }

  const byLabel = new Map(commands.map(command => [command.label, command]))
  // Both iterators advance in source order. Each literal span is visited at
  // most once, even in a long paste containing many examples and commands.
  const code = text.matchAll(CODE_REGION_RE)
  let region = code.next().value
  const skills = []

  const expanded = text.replace(TOOL_REF_RE, (token, raw, offset) => {
    while (region && region.index + region[0].length <= offset) {
      region = code.next().value
    }

    if (region && offset >= region.index) {
      return token
    }

    const command = byLabel.get(refLabel(raw))

    if (command === undefined) {
      return token
    }

    if (
      command.skill &&
      skills.length < MAX_HOISTED_SKILLS &&
      !skills.includes(command.skill) &&
      skillUsable(command.skill)
    ) {
      skills.push(command.skill)
    }

    return command.prompt
  })

  if (!skills.length) {
    return expanded
  }

  const body = expanded.replace(/^\s+/, '')

  if (body.startsWith('/')) {
    return expanded
  }

  return `${skills.map(skill => `/${skill}`).join(' ')} ${body}`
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

// ── DOM seam: injected "+" button + outside-above panel ──────────────────

const BUTTON_ATTR = 'data-veneer-qc-btn'
const PANEL_ATTR = 'data-veneer-qc-panel'
const CHIP_ATTR = 'data-veneer-qc-chip'
const LEADING_SLOT = '[data-slot="composer-leading-actions"]'
const ABOVE_STRIP = '[data-slot="composer-above"]'
const DOCK_SLOT = '[data-slot="composer-dock"]'
const ICON =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><path d="M9.2 1.6 3.6 9h3.6l-.9 5.4L12 7H8.4l.8-5.4Z"/></svg>'

let observer = null
let scanQueued = null
let moduleDisposed = false
let ctxRef = null
// Invalidate a previous registration's pending draft reads even if the next
// registration receives the very same host context.
let draftWrites = new Map()
/** The one open panel: { panel, dock, button, target } or null. */
let activePanel = null

function focusedSession() {
  try {
    const state = host && host.state
    const atomRef = state && state.focusedSessionId

    if (atomRef && typeof atomRef.get === 'function') {
      return atomRef.get() || null
    }
  } catch {
    // fall through
  }

  return null
}

function clearButtonActive() {
  const button = activePanel?.button

  if (button && typeof button.removeAttribute === 'function') {
    button.removeAttribute('data-open')
    button.removeAttribute('aria-expanded')
  }
}

function openButton(button) {
  if (button && typeof button.setAttribute === 'function') {
    button.setAttribute('data-open', '')
    button.setAttribute('aria-expanded', 'true')
  }
}

function composerDockOf(node) {
  if (!node || typeof node.closest !== 'function') {
    return null
  }

  try {
    return node.closest(DOCK_SLOT)
  } catch {
    return null
  }
}

function aboveStripOf(dock) {
  if (!dock || typeof dock.querySelector !== 'function') {
    return null
  }

  try {
    return dock.querySelector(ABOVE_STRIP)
  } catch {
    return null
  }
}

function nodeElement(tag, attributes, text) {
  const node = document.createElement(tag)

  if (attributes) {
    for (const name of Object.keys(attributes)) {
      node.setAttribute(name, attributes[name])
    }
  }

  if (text !== undefined) {
    node.textContent = text
  }

  return node
}

function notifyInsertError() {
  try {
    host.notify({ kind: 'error', message: translate('insertFailed') })
  } catch {
    // notify is best-effort
  }
}

function draftWithToken(current, token) {
  const base = typeof current === 'string' ? current : ''
  const sep = base && !base.endsWith('\n') ? '\n\n' : ''

  return `${base}${sep}${token} `
}

function pickCommand(command, panel) {
  if (moduleDisposed) {
    return
  }

  const live = livePanel()
  if (!live || live.panel !== panel) {
    return
  }

  const target = live.target
  closePanel()

  const token = chipToken(command && command.label)
  const composer = host && host.composer

  if (
    !composer ||
    typeof composer.getDraft !== 'function' ||
    typeof composer.setDraft !== 'function' ||
    !token
  ) {
    notifyInsertError()

    return
  }

  // Serialize read/modify/write on one draft. Other chats need not wait for
  // a slow getDraft or setDraft, and a failed insert cannot poison the queue.
  const queue = draftWrites
  const append = async () => {
    if (queue !== draftWrites) {
      return
    }

    // Read the live draft, then write it back with the chip token as its last
    // paragraph (block mode appends after a blank line, like the SDK's own
    // insertText). `insertText` trims its input, so it cannot carry the
    // trailing space we need: the ref value is `\S+`, and typing right after
    // the chip without a separator would fuse into another label.
    // A second read right before the write picks up keystrokes that landed
    // while the first getDraft was in flight.
    const first = await composer.getDraft(target)
    if (queue !== draftWrites) {
      return
    }

    const second = await composer.getDraft(target)
    if (queue !== draftWrites) {
      return
    }

    const latest = typeof second === 'string' ? second : first
    const ok = await composer.setDraft(target, draftWithToken(latest, token))

    if (!ok && queue === draftWrites) {
      notifyInsertError()
    }
  }

  const pending = (queue.get(target) || Promise.resolve()).then(append)
    .catch(() => {
      if (queue === draftWrites) {
        notifyInsertError()
      }
    })
    .finally(() => {
      if (queue.get(target) === pending) {
        queue.delete(target)
      }
    })
  queue.set(target, pending)
}

/** Panel order: grouped by palette colour (the mode order of CHIP_COLOR_KEYS,
 *  unknown tints as neutral), settings order kept inside one colour. */
function sortByColor(commands) {
  return commands
    .map((command, index) => ({ command, index }))
    .sort((a, b) => {
      const rankA = Math.max(0, CHIP_COLOR_KEYS.indexOf(a.command.color))
      const rankB = Math.max(0, CHIP_COLOR_KEYS.indexOf(b.command.color))

      return rankA - rankB || a.index - b.index
    })
    .map(entry => entry.command)
}

/** Hover text: the prompt, led by the bound skill's slash command when there is one. */
function chipTooltip(command) {
  if (!command.skill) {
    return command.prompt
  }

  return command.prompt ? `/${command.skill} — ${command.prompt}` : `/${command.skill}`
}

/** Build one panel element from the current prefs (plain DOM; labels/prompts
 *  go in as text/attributes, never as markup). */
function buildPanel() {
  const panel = nodeElement('div', { [PANEL_ATTR]: '', role: 'region', 'aria-label': translate('menuLabel') })
  const lane = nodeElement('div', { 'data-veneer-qc-lane': '' })
  const current = $prefs.get()
  const commands = sortByColor((current && current.commands) || [])

  if (!commands.length) {
    lane.appendChild(nodeElement('span', { 'data-veneer-qc-empty': '' }, translate('empty')))
  } else {
    for (const command of commands) {
      const chip = nodeElement(
        'button',
        { type: 'button', [CHIP_ATTR]: '', 'data-prompt': chipTooltip(command) },
        command.label
      )
      const tint = chipStyle(command.color)

      for (const key of Object.keys(tint)) {
        if (chip.style && typeof chip.style.setProperty === 'function') {
          chip.style.setProperty(key, tint[key])
        }
      }

      chip.addEventListener('click', event => {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault()
        }

        if (event && typeof event.stopPropagation === 'function') {
          event.stopPropagation()
        }

        pickCommand(command, panel)
      })
      lane.appendChild(chip)
    }
  }

  panel.appendChild(lane)

  const close = nodeElement('button', { type: 'button', 'data-veneer-qc-close': '' }, translate('close'))
  close.addEventListener('click', closePanel)
  panel.appendChild(close)

  return panel
}

let dismissOffs = []

function stopDismissWatch() {
  for (const off of dismissOffs) {
    try {
      if (typeof off === 'function') {
        off()
      }
    } catch {
      // best-effort
    }
  }

  dismissOffs = []
}

function startDismissWatch() {
  stopDismissWatch()

  if (typeof document === 'undefined') {
    return
  }

  const onKey = event => {
    if (event && event.key === 'Escape') {
      closePanel()
    }
  }

  const onPointer = event => {
    const live = livePanel()

    if (!live) {
      return
    }

    const target = event && event.target

    if (target && typeof target.closest === 'function') {
      if (target.closest(`[${PANEL_ATTR}]`) || target.closest(`[${BUTTON_ATTR}]`)) {
        return
      }
    }

    closePanel()
  }

  const listen = (type, listener) => {
    if (ctxRef && typeof ctxRef.addEventListener === 'function') {
      dismissOffs.push(ctxRef.addEventListener(document, type, listener, true))
      return
    }

    if (typeof document.addEventListener !== 'function') {
      return
    }

    document.addEventListener(type, listener, true)
    dismissOffs.push(() => {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener(type, listener, true)
      }
    })
  }

  listen('keydown', onKey)
  listen('pointerdown', onPointer)
  // A keyboard switch can reuse the same dock without an outside click.
  // The old panel must never send a command into another conversation.
  const focused = host?.state?.focusedSessionId
  if (typeof focused?.subscribe === 'function') {
    dismissOffs.push(focused.subscribe(() => {
      if (activePanel && activePanel.target !== (focusedSession() || 'new')) {
        closePanel()
      }
    }))
  }
}

function closePanel() {
  stopDismissWatch()

  if (activePanel && activePanel.panel && typeof activePanel.panel.remove === 'function') {
    activePanel.panel.remove()
  }

  clearButtonActive()
  activePanel = null
}

/** A detached dock still owns the panel's parentNode. Release the document
 *  listeners and DOM references even when the entire dock went away at once. */
function livePanel() {
  if (activePanel) {
    const { panel, button } = activePanel

    if (panel.parentNode && panel.isConnected !== false && button.isConnected !== false) {
      return activePanel
    }

    closePanel()
  }

  return null
}

function openPanelFor(button, dock) {
  const strip = aboveStripOf(dock)

  if (!strip) {
    return false
  }

  const target = focusedSession() || 'new'

  // A skill may have been installed/uninstalled since the last panel opened.
  refreshSkills()

  const panel = buildPanel()

  if (typeof strip.insertBefore === 'function') {
    strip.insertBefore(panel, strip.firstChild || null)
  } else {
    strip.appendChild(panel)
  }

  activePanel = { panel, dock, button, target }
  openButton(button)
  startDismissWatch()

  return true
}

/** Button click: toggle for this composer (open outside-above, or close). */
function togglePanel(button) {
  const dock = composerDockOf(button)

  if (!dock) {
    return
  }

  const live = livePanel()

  if (live && live.dock === dock) {
    closePanel()

    return
  }

  if (activePanel) {
    closePanel()
  }

  openPanelFor(button, dock)
}

function createButton() {
  const button = document.createElement('button')

  button.type = 'button'
  button.setAttribute(BUTTON_ATTR, '')
  button.setAttribute('aria-expanded', 'false')
  button.setAttribute('aria-label', translate('menuLabel'))
  button.setAttribute('title', translate('menuLabel'))
  // Static SVG literal only; no user data or prefs ever enters this string.
  button.innerHTML = ICON
  button.addEventListener('click', event => {
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault()
    }

    if (event && typeof event.stopPropagation === 'function') {
      event.stopPropagation()
    }

    togglePanel(button)
  })

  return button
}

/** Put one button right after the "+" attach trigger of every mounted composer. */
function scanComposers() {
  if (moduleDisposed || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return
  }

  let containers = []

  try {
    containers = document.querySelectorAll(LEADING_SLOT)
  } catch {
    containers = []
  }

  for (const container of containers) {
    if (!container) {
      continue
    }

    let existing = null

    try {
      existing = container.querySelector(`[${BUTTON_ATTR}]`)
    } catch {
      existing = null
    }

    if (existing) {
      // The label is copied at creation; keep it following a locale switch.
      const label = translate('menuLabel')
      if (existing.getAttribute?.('aria-label') !== label) {
        existing.setAttribute('aria-label', label)
        existing.setAttribute('title', label)
      }

      continue
    }

    let anchor = null

    try {
      const icon = container.querySelector('.codicon-add')
      anchor =
        (icon && typeof icon.closest === 'function' && icon.closest('button')) || container.querySelector('button')
    } catch {
      anchor = null
    }

    if (anchor && typeof anchor.insertAdjacentElement === 'function') {
      anchor.insertAdjacentElement('afterend', createButton())
    }
  }

  // A chat unmounting must not leave a stale open-panel record behind.
  livePanel()
}

function queueScan() {
  if (moduleDisposed || scanQueued) {
    return
  }

  const pending = Promise.resolve().then(() => {
    if (scanQueued === pending) {
      scanQueued = null
      scanComposers()
    }
  })
  scanQueued = pending
}

function bringsLeadingActions(node) {
  if (!node || node.nodeType !== 1) {
    return false
  }

  return node.matches?.(LEADING_SLOT) ||
    (node.childElementCount !== 0 && Boolean(node.querySelector?.(LEADING_SLOT)))
}

function batchTouchesComposer(records) {
  for (const record of records) {
    // Only the action lane owns a bolt button. Ordinary typing in the dock
    // and changes to the panel above it do not require a document-wide scan.
    if (record.target?.closest?.(LEADING_SLOT)) {
      return true
    }

    for (const node of record.addedNodes || []) {
      if (bringsLeadingActions(node)) {
        return true
      }
    }
  }

  return false
}

function startObserver() {
  if (typeof document === 'undefined' || !document.body) {
    return
  }

  const onMutations = records => {
    // Detached subtrees can be entire transcripts. A connection check on the
    // active panel is enough, without searching the removed nodes.
    if (activePanel) {
      livePanel()
    }

    if (batchTouchesComposer(records)) {
      queueScan()
    }
  }

  try {
    if (ctxRef && typeof ctxRef.observeMutations === 'function') {
      observer = { disconnect: ctxRef.observeMutations(onMutations, { childList: true, subtree: true, elementsOnly: true }) }
      return
    }

    if (typeof MutationObserver !== 'function') {
      return
    }

    observer = new MutationObserver(onMutations)
    observer.observe(document.body, { childList: true, subtree: true })
  } catch {
    observer = null
  }
}

function removeButtons() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return
  }

  try {
    for (const button of document.querySelectorAll(`[${BUTTON_ATTR}]`)) {
      if (button && typeof button.remove === 'function') {
        button.remove()
      }
    }
  } catch {
    // best-effort
  }
}

// ── settings page ─────────────────────────────────────────────────────────
// A local draft written on Save: a half-typed row must not land in the panel.

const MUTED = { color: 'var(--ui-text-tertiary)' }

function SettingsPage() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`${I18N_NS}.${key}`, ...args)
  const saved = useValue($prefs)
  const skills = useValue($skills)
  const skillList = (skills && skills.items) || []
  const [draft, setDraft] = useState(() => readPrefsFrom(saved))
  // One row expanded at a time; every row starts collapsed to a single line.
  const [editing, setEditing] = useState(null)

  useEffect(() => {
    setDraft(readPrefsFrom(saved))
  }, [saved])

  // The picker lists exactly the slash skills the backend offers right now.
  useEffect(() => {
    refreshSkills(true)
  }, [])

  const skillOptionsFor = row => {
    const options = skillList.slice()

    if (row.skill && !options.some(item => item.slug === row.skill)) {
      options.push({ slug: row.skill, description: '' })
    }

    return options
  }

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
        : { ...previous, commands: [...previous.commands, { label: '', prompt: '', color: 'neutral', skill: '' }] }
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
                  jsx('div', {
                    className: 'flex gap-2',
                    children: jsxs(Select, {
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
                  }),
                  jsxs('div', {
                    className: 'flex flex-col gap-1',
                    children: [
                      jsxs(Select, {
                        value: row.skill || NO_SKILL,
                        onValueChange: value => update(index, 'skill', value === NO_SKILL ? '' : value),
                        children: [
                          jsx(SelectTrigger, {
                            style: { width: '100%' },
                            children: jsx(SelectValue, { placeholder: t('settings.noSkill') })
                          }),
                          jsx(SelectContent, {
                            children: [
                              jsx(SelectItem, { value: NO_SKILL, children: t('settings.noSkill') }, NO_SKILL),
                              ...skillOptionsFor(row).map(item =>
                                jsx(SelectItem, { value: item.slug, children: `/${item.slug}` }, item.slug)
                              )
                            ]
                          })
                        ]
                      }),
                      jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.skillHint') })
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
                      row.skill
                        ? jsx('span', { className: 'text-xs', style: MUTED, children: `/${row.skill}` })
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
              setDraft(savePrefs({ ...draft, commands: migrateAddedDefaults(normalizeCommands(draft.commands)) }))
              setEditing(null)
            },
            children: t('button.fill')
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

export default {
  id: ID,
  name: 'Quick commands',
  description:
    'Adds a Quick commands button beside the composer + that opens a same-width panel above the composer — Settings ▸ Plugins ▸ Veneer.',
  messages: MESSAGES,
  settings: SettingsPage,
  register(ctx) {
    store = ctx.storage
    ctxRef = ctx
    $prefs.set(readPrefs())
    moduleDisposed = false
    activePanel = null

    // The bound-skill picker and the expansion's "still offered?" check both
    // read the slash skill catalog; best-effort, the settings page refetches.
    refreshSkills(true)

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

    // An open panel re-renders in place when the command list is saved.
    const redrawPanel = () => {
      const live = livePanel()

      if (!live) {
        return
      }

      const { button, dock } = live

      closePanel()
      openPanelFor(button, dock)
    }
    const offPrefs = $prefs.subscribe(redrawPanel)
    const offLocale = ctx.i18n?.onLocaleChange?.(() => {
      scanComposers()
      redrawPanel()
    })

    // Cover every composer already on screen, then watch for new ones (a chat
    // tile mounting) and for remounts that replace a whole pane.
    scanComposers()
    startObserver()

    // `@tool:<label>` refs become prompts right before the message is sent. The
    // middleware chain runs ahead of slash routing and before the send, so a
    // chip ref never reaches the transcript as a literal ref.
    let offMiddleware = null

    if (ctx && typeof ctx.register === 'function') {
      try {
        const cancel = ctx.register({
          id: `${ID}.expand`,
          area: COMPOSER_AREAS.middleware,
          data: {
            handler: draft => {
              if (!draft || typeof draft !== 'object') {
                return draft
              }

              const text = draft.text || ''
              const next = expandTokens(text)

              return next === text ? draft : { ...draft, text: next }
            }
          }
        })

        offMiddleware = typeof cancel === 'function' ? cancel : null
      } catch (error) {
        console.warn('[veneer] commands middleware', error instanceof Error ? error.message : error)
      }
    }

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        moduleDisposed = true
        draftWrites = new Map()
        scanQueued = null
        skillsInFlight = null
        skillsFetchedAt = 0
        $skills.set({ loaded: false, items: [] })

        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        if (observer) {
          try {
            observer.disconnect()
          } catch {
            // best-effort teardown
          }

          observer = null
        }

        if (typeof offPrefs === 'function') {
          offPrefs()
        }

        if (typeof offLocale === 'function') {
          offLocale()
        }

        if (typeof offMiddleware === 'function') {
          try {
            offMiddleware()
          } catch {
            // best-effort teardown
          }

          offMiddleware = null
        }

        closePanel()
        removeButtons()
        ctxRef = null

        if (style && typeof style.remove === 'function') {
          style.remove()
        }
      })
    }
  }
}
