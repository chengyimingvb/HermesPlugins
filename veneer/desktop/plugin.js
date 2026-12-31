/**
 * GENERATED FILE — do not edit by hand.
 * Source: veneer/src/*.js. Rebuild: node tools/build-veneer.mjs
 */

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import {
  atom,
  Button,
  Checkbox,
  host,
  usePluginI18n,
  useValue,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  COMPOSER_AREAS,
  Textarea
} from '@hermes/plugin-sdk'

// ── veneer shell ───────────────────────────────────────────────────────────
/**
 * veneer — one appearance bundle for the Hermes desktop UI.
 *
 * Seven independent modules live in sibling sources and are concatenated into
 * one factory-scoped bundle by tools/build-veneer.mjs:
 *
 *   layout  — bubble spans the conversation column (bubble-layout)
 *   process — running turn collapsed into one live status line (bubble-process)
 *   sidebar — sidebar outline / project chat fold / running effects (sidebar-toolkit)
 *   fade    — transcript fades in when switching chats (chat-switch-fade)
 *   newchat — instant feedback for the sidebar New chat click (newchat)
 *   tabs    — close-other-chat-tabs button at the end of the tab strip (tabs)
 *   commands — configurable quick commands beside the composer "+" (quick-commands)
 *
 * Each module keeps its own lexical scope (a factory function) and its own
 * teardown. One Settings page (Settings ▸ Plugins ▸ Veneer) carries the seven
 * switches, with each module's knobs (if it has any; tabs and newchat have
 * none) under its own switch: turning one off disposes only that module's
 * registrations, observers, timers and <style>.
 *
 * Preferences: the modules that store them (layout, process, sidebar, fade,
 * commands) keep each record under `<ns>.prefs` in the veneer plugin's storage
 * (`hermes.plugin.veneer.<ns>.prefs`). On first read a missing record falls
 * back to the legacy standalone plugin's key
 * (`hermes.plugin.<legacy-id>.prefs`), so tuned values survive the merge.
 * tabs, newchat and commands have no legacy standalone plugin key.
 *
 * No core edit. Disable the plugin to restore stock behaviour.
 *
 * Plain ESM, loaded uncompiled. Only react / react/jsx-runtime /
 * @hermes/plugin-sdk resolve as bare specifiers.
 */


const VENEER_ID = 'veneer'

// ── module registry ────────────────────────────────────────────────────────
// Namespaces are the storage and i18n key prefixes; legacyId is the standalone
// plugin whose stored prefs are read until a module saves its own record.

const MODULE_NS = ['layout', 'process', 'sidebar', 'fade', 'tabs', 'newchat', 'commands']
const LEGACY_PLUGIN = {
  layout: 'bubble-layout',
  process: 'bubble-process',
  sidebar: 'sidebar-toolkit',
  fade: 'chat-switch-fade',
  // tabs never shipped as a standalone plugin: no legacy storage key to read.
  tabs: null,
  // newchat is new with the module: no legacy storage key to read.
  newchat: null,
  // commands is new with the module: no legacy storage key to read.
  commands: null
}
const SWITCH_KEY = 'switches'
const SWITCH_DEFAULTS = {
  layout: true,
  process: true,
  sidebar: true,
  fade: true,
  tabs: true,
  newchat: true,
  commands: true
}

const VENEER_MESSAGES = {
  zh: {
    intro: '四个外观功能、一个标签条按钮、一个新对话即时反馈和一个快捷指令面板合在一个插件里。关闭某一个只会停用它自己的样式、监听和参数区块，其余保持运行；各功能的参数在对应开关下方。',
    switches: {
      layout: {
        label: '气泡布局（铺满对话列）',
        hint: '用户气泡占满对话列、文字左对齐，气泡底色随强调色混色，最新一条消息出现动画；参数见下方。'
      },
      process: {
        label: '运行过程折叠成一行',
        hint: '运行中一轮隐藏工具行/思考行，在气泡下方显示一行实时动作、步数与计时；参数见下方。'
      },
      sidebar: {
        label: '侧边栏修复与增强',
        hint: 'Agent 卡片描边（保留卡片自身 1px 细线）、项目内旧对话折叠、鼠标点击后的状态显示、Agent 运行中流光；参数见下方。'
      },
      fade: {
        label: '切换对话淡入',
        hint: '切换对话时对话区淡入（可加上浮）；参数见下方。'
      },
      tabs: {
        label: '标签条：关闭其他对话标签',
        hint: '在对话标签条右端加一个按钮，点击关闭所有非活跃的对话标签；正在运行或等待输入的会保留。条内有非活跃对话标签即显示按钮，全部在运行时灰显不可点。'
      },
      newchat: {
        label: '新对话即时反馈（占位标签）',
        hint: '点侧栏「新建会话」、项目行「+」/项目空列表「新建对话」、Agent 卡片「+」或标签条「+」后立刻切到加载中的新对话：选中态马上落到占位标签上，旧标签和侧栏当前行同时取消选中；并盖住旧对话、显示加载圈和顶部「正在打开新对话…」胶囊。后台 session.create 或新对话表面还在切换时一直保持加载态；只有新对话真正出现在屏幕上才揭开。标签条「+」落在空白草稿上时核心只前置草稿，不出盖层；激活 Browser 标签时该「+」不介入；8 秒兜底清理；同入口重复点击被吞掉；创建失败弹错误 toast 时立即清掉可重试。'
      },
      commands: {
        label: '快捷指令（输入框「+」旁闪电按钮）',
        hint: '在输入框「+」右边注入一个闪电按钮，点开面板列出配置好的指令；点一条把同名标签（如 执行）插进输入框，发送时标签展开成提示词；指令（名称 / 色 / 提示词）在下方增删改。'
      }
    },
    enable: '启用此功能',
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    intro:
      'Four appearance features, a tab-strip button, instant new-chat feedback and a quick-commands panel in one plugin. Turning one off disposes only its own styles, listeners and knob block; the rest keep running. Per-feature knobs sit under each switch.',
    switches: {
      layout: {
        label: 'Bubble layout (full column)',
        hint: 'User bubble spans the conversation column, left-aligned, fill mixed with the accent, newest-message entry animation; knobs below.'
      },
      process: {
        label: 'Running turn as one line',
        hint: 'Hides the live turn tool/thinking rows and shows one live activity line (action, step, timers); knobs below.'
      },
      sidebar: {
        label: 'Sidebar fixes and enhancements',
        hint: "Agent card rule (keeps the card's own 1px rule), project chat fold, mouse-click-safe status, running-agent arc; knobs below."
      },
      fade: {
        label: 'Chat switch fade',
        hint: 'Fades (optionally lifts) the transcript when switching chats; knobs below.'
      },
      tabs: {
        label: 'Tab strip: close other chat tabs',
        hint: 'Adds a button at the end of the chat tab strip that closes every inactive conversation tab; tabs that are running or waiting for input stay open. Shown while the strip holds an inactive conversation tab, greyed out while all of them are busy.'
      },
      newchat: {
        label: 'New chat instant feedback (ghost tab)',
        hint: 'A New chat click (sidebar row, project +, empty-project row, agent-card +, tab-strip +) immediately selects a loading new chat: the ghost tab takes the selected fill, the old tab and sidebar row drop theirs, and an opaque cover with a centred spinner hides the old transcript. The cover stays while session.create or the new surface is still switching, and lifts only when the new chat is actually on screen. A strip + on an untitled draft paints no cover; a Browser tab plus is not a New chat entry; a repeat click is swallowed; a failed create clears at once; 8 s cap.'
      },
      commands: {
        label: 'Quick commands (bolt button beside composer +)',
        hint: 'Adds a bolt button right of the composer + that opens a panel of the configured commands; picking one drops a chip showing its own name into the input, and the prompt replaces it on send. Edit label / colour / prompt / bound skill below.'
      }
    },
    enable: 'Enable this feature',
    button: { save: 'Save', reset: 'Reset' },
    toast: { saved: 'Saved' }
  }
}

// ── preferences (ctx.storage) ──────────────────────────────────────────────

let veneerStore = null

const $switches = atom(SWITCH_DEFAULTS)

function normalizeSwitches(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const clean = {}

  for (const ns of MODULE_NS) {
    clean[ns] = typeof source[ns] === 'boolean' ? source[ns] : SWITCH_DEFAULTS[ns]
  }

  return clean
}

function readSwitches() {
  let raw = {}

  try {
    raw = (veneerStore && veneerStore.get(SWITCH_KEY, {})) || {}
  } catch (error) {
    console.warn('[veneer] switches', error instanceof Error ? error.message : error)
  }

  return normalizeSwitches(raw)
}

function saveSwitches(next) {
  const patch = next && typeof next === 'object' ? next : {}
  const clean = normalizeSwitches({ ...readSwitches(), ...patch })

  try {
    if (veneerStore) {
      veneerStore.set(SWITCH_KEY, clean)
    }
  } catch (error) {
    console.warn('[veneer] switches save', error instanceof Error ? error.message : error)
  }

  $switches.set(clean)

  return clean
}

// ── settings page ──────────────────────────────────────────────────────────

const MUTED = { color: 'var(--ui-text-tertiary)' }
const SECTION_STYLE = { borderTop: '1px solid var(--ui-stroke-tertiary)', paddingTop: 12 }
const TITLE_STYLE = {
  borderLeft: '4px solid var(--ui-accent)',
  backgroundColor: 'color-mix(in srgb, var(--ui-accent) 16%, transparent)',
  padding: '6px 10px',
  borderRadius: 6,
  lineHeight: 1.3
}

function VeneerSettingsPage({ modules }) {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`veneer.${key}`, ...args)
  const saved = useValue($switches)
  const [draft, setDraft] = useState(saved)

  useEffect(() => {
    setDraft(saved)
  }, [saved])

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('intro') }),
      ...MODULE_NS.map(ns =>
        jsxs(
          'div',
          {
            className: 'flex flex-col gap-2',
            style: SECTION_STYLE,
            children: [
              jsx('div', {
                className: 'flex items-center text-lg font-semibold',
                style: { ...TITLE_STYLE, color: 'var(--ui-text-primary)' },
                children: t(`switches.${ns}.label`)
              }),
              jsxs('div', {
                className: 'flex flex-col gap-2',
                style: { paddingLeft: 14 },
                children: [
                  jsxs('label', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Checkbox, {
                        checked: Boolean(draft[ns]),
                        onCheckedChange: value => {
                          const next = { ...draft, [ns]: value === true }
                          setDraft(next)
                          saveSwitches(next)
                        }
                      }),
                      jsx('span', { className: 'text-xs font-medium', children: t('enable') })
                    ]
                  }),
                  jsx('span', { className: 'text-xs', style: MUTED, children: t(`switches.${ns}.hint`) }),
                  // Knobs live with the module that owns them; a stopped module has
                  // no bound store, so its block only shows while the switch is on.
                  saved[ns] && modules[ns].settings ? jsx(modules[ns].settings, {}) : null
                ]
              })
            ]
          },
          ns
        )
      ),
      jsxs('div', {
        className: 'flex gap-2',
        style: SECTION_STYLE,
        children: [
          jsx(Button, {
            size: 'sm',
            onClick: () => {
              setDraft(saveSwitches(draft))
              host.notify({ kind: 'success', message: t('toast.saved') })
            },
            children: t('button.save')
          }),
          jsx(Button, {
            size: 'sm',
            variant: 'secondary',
            onClick: () => setDraft(saveSwitches(SWITCH_DEFAULTS)),
            children: t('button.reset')
          })
        ]
      })
    ]
  })
}

// ── module scope ───────────────────────────────────────────────────────────
// A proxy over the plugin context: every registration, listener, timer and
// onDispose cleanup the module makes is collected so disabling ONE module
// disposes exactly its own resources. Storage is namespaced per module and
// falls back to that module's legacy standalone prefs on first read.

function readLegacyPrefs(pluginId, key) {
  if (!pluginId || typeof window === 'undefined' || !window.localStorage) {
    return undefined
  }

  try {
    const raw = window.localStorage.getItem(`hermes.plugin.${pluginId}.${key}`)

    if (raw === null) {
      return undefined
    }

    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function createMutationHub() {
  const subscribers = new Set()
  let observer = null

  const hasElement = nodes => {
    for (const node of nodes || []) {
      if (node.nodeType === 1) {
        return true
      }
    }
    return false
  }
  const structural = record =>
    record.type !== 'childList' || hasElement(record.addedNodes) || hasElement(record.removedNodes)

  const dispatch = records => {
    const first = records[0]

    if (!first) {
      return
    }

    // Most batches contain just one kind of change (a stream of child nodes,
    // or class changes). Share that array and skip unrelated modules entirely.
    const uniform = records.length === 1 ||
      records.every(record => record.type === first.type && record.attributeName === first.attributeName)
    let elementRecords

    for (const sub of [...subscribers]) {
      if (!subscribers.has(sub) || (uniform && !sub.accepts(first))) {
        continue
      }

      try {
        // Streaming text swaps and timer ticks cannot move a button, panel or
        // chat surface. Filter once for all structural observers, even when
        // text and element changes arrive in the same commit.
        if (sub.elementsOnly && !elementRecords) {
          elementRecords = records.every(structural) ? records : records.filter(structural)
        }
        const source = sub.elementsOnly ? elementRecords : records
        const batch = uniform ? source : source.filter(sub.accepts)

        if (batch.length) {
          sub.callback(batch)
        }
      } catch (error) {
        console.warn('[veneer] mutation listener', error instanceof Error ? error.message : error)
      }
    }
  }

  const observe = () => {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') {
      return
    }

    if (!subscribers.size) {
      observer?.disconnect()
      return
    }

    if (!observer) {
      observer = new MutationObserver(dispatch)
    }

    const all = [...subscribers]
    const attributes = all.filter(sub => sub.attributes)
    const options = {
      subtree: true,
      childList: all.some(sub => sub.childList),
      attributes: attributes.length > 0
    }

    if (options.attributes && attributes.every(sub => sub.filter)) {
      options.attributeFilter = [...new Set(attributes.flatMap(sub => [...sub.filter]))]
    }

    // Updating observe() on the same root keeps records already queued for
    // the remaining modules. disconnect() would silently discard them.
    observer.observe(document.documentElement || document.body, options)
  }

  return {
    subscribe(callback, options = { childList: true }) {
      const childList = Boolean(options.childList)
      const attributes = Boolean(options.attributes)
      const filter = Array.isArray(options.attributeFilter) ? new Set(options.attributeFilter) : null
      const accepts = record => record.type === 'childList'
        ? childList
        : attributes && record.type === 'attributes' && (!filter || filter.has(record.attributeName))
      const sub = { callback, childList, attributes, filter, accepts, elementsOnly: Boolean(options.elementsOnly) }
      subscribers.add(sub)
      observe()

      return () => {
        if (subscribers.delete(sub)) {
          observe()
        }
      }
    },
    dispose() {
      subscribers.clear()
      observer?.disconnect()
      observer = null
    }
  }
}

function createModuleScope(ctx, ns, legacyId, offs, mutations) {
  // Every cleanup is tracked so disabling one module disposes exactly its own resources.
  // The returned canceller un-registers itself too, and a one-shot timer drops its cleanup
  // the moment it fires: streaming arms ~6 timers a second (1s tick + 200ms repaints), and
  // a list that only ever grows is ~20k dead closures per hour of streaming.
  const forget = cancel => {
    const at = offs.indexOf(cancel)
    if (at === -1) {
      return false
    }

    offs.splice(at, 1)
    return true
  }

  const remember = off => {
    if (typeof off !== 'function') {
      return off
    }

    // A module's own onDispose may also call this handle. Store the same
    // idempotent wrapper in the teardown snapshot so the SDK sees one call.
    const cancel = () => {
      if (forget(cancel)) {
        off()
      }
    }

    offs.push(cancel)
    return cancel
  }

  const timer = schedule => (fn, ms) => {
    let cancel = null
    cancel = remember(schedule(() => {
      if (typeof cancel !== 'function' || forget(cancel)) {
        fn()
      }
    }, ms))
    return cancel
  }

  const storage = {
    get(key, fallback) {
      const stored = ctx.storage.get(`${ns}.${key}`, undefined)

      if (stored !== undefined) {
        return stored
      }

      const legacy = readLegacyPrefs(legacyId, key)

      return legacy === undefined ? fallback : legacy
    },
    set(key, value) {
      ctx.storage.set(`${ns}.${key}`, value)
    },
    remove(key) {
      ctx.storage.remove(`${ns}.${key}`)
    }
  }

  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'storage') {
        return storage
      }

      if (prop === 'onDispose') {
        return fn => {
          if (typeof fn === 'function') {
            offs.push(fn)
          }
        }
      }

      if (prop === 'onEvent') {
        return (type, listener) => remember(target.onEvent(type, listener))
      }

      if (prop === 'onRequest') {
        return (name, handler) => remember(target.onRequest(name, handler))
      }

      if (prop === 'setTimeout') {
        return timer((fn, ms) => target.setTimeout(fn, ms))
      }

      if (prop === 'setInterval') {
        return (fn, ms) => remember(target.setInterval(fn, ms))
      }

      if (prop === 'addEventListener') {
        return (element, type, listener, options) => remember(target.addEventListener(element, type, listener, options))
      }

      if (prop === 'observeMutations' && mutations) {
        return (callback, options) => remember(mutations.subscribe(callback, options))
      }

      const value = Reflect.get(target, prop, target)

      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

// ── register ───────────────────────────────────────────────────────────────

export default {
  id: VENEER_ID,
  name: 'Veneer',
  description: 'One desktop UI bundle — bubble layout, running-turn line, sidebar fixes, chat fade, new-chat feedback, a close-other-tabs button and quick commands, each switchable on the Veneer page.',
  register(ctx) {
    veneerStore = ctx.storage
    $switches.set(readSwitches())

    const modules = {
      layout: createBubbleLayoutModule(),
      process: createBubbleProcessModule(),
      sidebar: createSidebarToolkitModule(),
      fade: createChatSwitchFadeModule(),
      tabs: createTabsModule(),
      newchat: createNewChatModule(),
      commands: createQuickCommandsModule()
    }

    if (ctx.i18n && typeof ctx.i18n.register === 'function') {
      const bundles = { zh: { veneer: VENEER_MESSAGES.zh }, en: { veneer: VENEER_MESSAGES.en } }

      for (const ns of MODULE_NS) {
        const messages = modules[ns].messages

        if (!messages) {
          continue
        }

        // A module may carry copy beyond zh/en (newchat's draft placeholder has
        // to equal core's in every bundled locale): merge each locale it declares.
        for (const [locale, strings] of Object.entries(messages)) {
          if (strings) {
            bundles[locale] = { ...(bundles[locale] || {}), [ns]: strings }
          }
        }
      }

      ctx.i18n.register(bundles)
    }

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs',
        title: 'Veneer',
        icon: 'paintcan',
        order: 70,
        render: () => jsx(VeneerSettingsPage, { modules })
      })
    }

    const mutations = createMutationHub()
    const active = new Map()

    const stopModule = ns => {
      const offs = active.get(ns)

      if (!offs) {
        return
      }

      active.delete(ns)

      // Snapshot: a canceller un-registers itself from `offs` when called, so iterating
      // the live array would skip every other cleanup.
      for (const off of [...offs].reverse()) {
        try {
          off()
        } catch (error) {
          // best-effort teardown
        }
      }

      offs.length = 0
    }

    const startModule = ns => {
      if (active.has(ns)) {
        return
      }

      const offs = []
      const scope = createModuleScope(ctx, ns, LEGACY_PLUGIN[ns], offs, mutations)

      try {
        modules[ns].register(scope)
        active.set(ns, offs)
      } catch (error) {
        console.warn(`[veneer] ${ns} failed to start`, error instanceof Error ? error.message : error)

        for (const off of [...offs].reverse()) {
          try {
            off()
          } catch {
            // best-effort teardown
          }
        }
      }
    }

    const reconcile = state => {
      for (const ns of MODULE_NS) {
        if (state[ns]) {
          startModule(ns)
        } else {
          stopModule(ns)
        }
      }
    }

    // nanostores fires immediately: the first reconcile starts every module
    // whose switch is on; each later save starts/stops only what changed.
    const unsubscribeSwitches = $switches.subscribe(state => reconcile(state))

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        unsubscribeSwitches()

        for (const ns of [...active.keys()]) {
          stopModule(ns)
        }

        mutations.dispose()
      })
    }
  }
}

// ── module: bubble-layout (factory scope) ───────────────
function createBubbleLayoutModule() {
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

return {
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
}

// ── module: bubble-process (factory scope) ───────────────
function createBubbleProcessModule() {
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

return {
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
}

// ── module: sidebar-toolkit (factory scope) ───────────────
function createSidebarToolkitModule() {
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

return {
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
}

// ── module: chat-switch-fade (factory scope) ───────────────
function createChatSwitchFadeModule() {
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

return {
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
}

// ── module: newchat (factory scope) ───────────────
function createNewChatModule() {
/**
 * newchat — instant feedback for the sidebar's New chat click.
 *
 * Advanced mode with a chat on screen: the sidebar New chat row stacks a new
 * tab, and core only opens it AFTER the gateway answers `session.create`
 * (app/chat/new-session-tab.ts: "a draft tab only exists once the create
 * answers"). The row itself shows nothing while it waits, so the click reads
 * as dead for as long as that round trip takes.
 *
 * Presentation only, no core edit:
 *  - pointerdown on a New-chat entry (sidebar row, a project row's "+", an
 *    empty project's New chat row, an agent card's "+", the tab-strip "+")
 *    shows a spinner on it (data-veneer-nc-pending);
 *  - the click immediately covers the chat column it came from (a second
 *    visible column stays interactive) with an opaque surface-coloured veil and
 *    a centred spinner (the old transcript is NOT shown), places a ghost tab
 *    (spinner + the draft placeholder name) at the end of that column's chat
 *    strip, and puts a small "Opening new chat…" pill at the top centre of the
 *    window — the click reads as an instant switch onto a loading new chat,
 *    even while `session.create` is still in flight;
 *  - the column is the strip "+"'s own tree group, or the focused chat
 *    surface's column for a sidebar entry (core leaves `data-chat-unfocused`
 *    off the focused/hovered column): cover, inert, ghost tab and strip wait
 *    never touch the other column in a split view;
 *  - the selected conversation moves at the same moment: while waiting, the
 *    previously active tab and the sidebar's current row lose their selected
 *    look, and the ghost (then the silently adopted real tab) wears the
 *    selected-tab fill. Core keeps `data-active` / `aria-current` on the old
 *    chat until it fronts the new pane, so this is CSS on the waiting root
 *    rather than a fight with React over those attributes;
 *  - core adopts a new tile SILENTLY (the tab appears, the zone's active pane
 *    stays put) and only fronts it afterwards (`revealTreePane`). Treating the
 *    new tab as arrival used to lift the cover while the previous chat was
 *    still on screen. A later New chat for another agent also remounts the
 *    current surface and may rewrite the profile URL before the new tab
 *    exists. The cover stays until the VISIBLE chat is a session-tile the
 *    click had not seen, and that surface is no longer holding
 *    `data-session-switching`;
 *  - a repeat click on the SAME entry while its create is pending is swallowed
 *    in the capture phase, before core's onClick runs: project "+" and the
 *    tab-strip "+" are not single-flighted in core, so a double click there
 *    would otherwise open two "Untitled chat" tabs;
 *  - a failed create answers with core's error toast (role=alert); an alert
 *    node that was not up at the click clears the pending state at once, so the
 *    next click retries instead of being swallowed;
 *  - the strip "+" on an ACTIVE untitled draft tab is core's
 *    frontUntouchedDraftTab (no create, no new tab): no ghost/veil is painted
 *    and the press drops on the click. A Browser (preview-tile:*) tab's "+"
 *    mints another Browser tab, not a chat, and is never a New-chat entry;
 *  - fail-safes: an 8 s cap after the click, a 1.5 s leash for a press that
 *    never became a click (dragged off the row), and dispose removes style,
 *    listeners, observer, veil state and any ghost.
 *
 * The DOM anchors are core's shipped shapes: the sidebar row
 * `button.portal-new-session-main` in `[data-slot="new-session-split"]`
 * (sidebar/simplified-new-session.tsx), a project row's New chat `+`
 * (`button.portal-project-new`) and an empty project's New chat row
 * (`button.portal-project-empty-new`) (sidebar/portal/portal-agent-projects.tsx),
 * an agent card's New chat `+` (`button.portal-agent-new`)
 * (sidebar/portal/portal-agent-groups.tsx),
 * the tab-strip "+" (a `<button>` in a `<span>` directly under the strip's
 * `[role="tablist"]`, ui/pane-tab.tsx PaneStripGlyph / tree-group.tsx), and
 * `[data-zone-tabstrip]` → `[role="tablist"]` → `[data-tree-tab]`
 * (ui/pane-tab.tsx PaneTabStrip; tile tabs are `session-tile:<storedId>`).
 * Chat surfaces carry `data-session-anchor` (`workspace` or
 * `session-tile:<storedId>`, app/chat/index.tsx); keep-alive hosts hide
 * inactive tabs with `data-pane-hidden`. Portal shell only (all of these
 * are portal chrome).
 *
 * No core edit. Disable the module's switch to restore the stock click.
 */

const ID = 'newchat'
/** Merged veneer bundle: messages live under the veneer plugin, namespaced per module. */
const I18N_NS = 'newchat'

/** Stable element id: renaming it strands the old <style> in the document. */
const STYLE_ID = 'veneer-newchat-css'

const BTN_SEL = 'button.portal-new-session-main'
const BTN_SELS = [BTN_SEL, 'button.portal-project-new', 'button.portal-project-empty-new', 'button.portal-agent-new']
const PENDING_ATTR = 'data-veneer-nc-pending'
const GHOST_ATTR = 'data-veneer-nc-ghost'
/** Stamped on the silently adopted real tab so it looks selected before core fronts it. */
const FRONT_ATTR = 'data-veneer-nc-front'
const SPIN_ATTR = 'data-veneer-nc-spin'
const LABEL_ATTR = 'data-veneer-nc-label'
/** Set on the document root while waiting: veils the originating chat surface. */
const WAIT_ATTR = 'data-veneer-nc-waiting'
/** Stamped on the chat surface being covered, so a second visible pane stays live. */
const COVER_ATTR = 'data-veneer-nc-cover'
/** Stamped on the tab strip that owns the pending new chat. */
const STRIP_WAIT_ATTR = 'data-veneer-nc-strip'
/** Stamped on the sidebar row that was current at the click. */
const ROW_WAIT_ATTR = 'data-veneer-nc-row'
/** The floating "Opening new chat…" pill, appended to <body>. */
const PILL_ATTR = 'data-veneer-nc-pill'
const STRIP_SEL = '[data-zone-tabstrip]'
const TABLIST_SEL = '[role="tablist"]'
const TAB_SEL = '[data-tree-tab]'
const ZONE_SEL = '[data-tree-group]'
const SURFACE_SEL = '[data-chat-surface]'
const LABEL_SEL = '[data-slot="pane-tab-label"]'
const WORKSPACE_TAB_SEL = '[data-tree-tab="workspace"]'
const HIDDEN_PANE_SEL = '[data-pane-hidden]'
const ANCHOR_ATTR = 'data-session-anchor'
const UNFOCUSED_ATTR = 'data-chat-unfocused'
const SWITCHING_ATTR = 'data-session-switching'
const SESSION_PREFIX = 'session-tile:'
const PREVIEW_PREFIX = 'preview-tile:'

/** Cap on the whole pending presentation (a failed create answers with a toast). */
const LIMIT_MS = 8000
/** A pointerdown that produces no click (drag off the row) drops its spinner here. */
const PRESS_MS = 1500

// Shaped from the strip's own PaneTab (h-full flex item, active-tab surface and
// underline) and from `.portal-chrome-button` sizing for the row spinner, so the
// ghost blends into the strip until the real tab replaces it.
const CSS = [
  '@keyframes veneer-nc-spin { to { transform: rotate(360deg); } }',
  `:root[data-shell='portal'] [${PENDING_ATTR}]::after {`,
  '  content: "";',
  '  display: block;',
  '  flex: none;',
  '  margin-left: auto;',
  '  width: 0.75rem;',
  '  height: 0.75rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.6;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] {`,
  '  position: relative;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  gap: 0.375rem;',
  '  flex: none;',
  '  height: 2rem;',
  '  min-width: 0;',
  '  max-width: 12rem;',
  '  padding: 0 0.75rem;',
  '  overflow: hidden;',
  '  white-space: nowrap;',
  '  border-radius: var(--portal-radius-control, 0.375rem);',
  '  font-size: var(--portal-type-ui-size, 0.6875rem);',
  '  font-weight: var(--portal-weight-medium, 500);',
  '  line-height: 1;',
  '  color: var(--portal-nav-ink-active, var(--ui-text-primary));',
  '  background-color: var(--portal-nav-fill-selected, var(--pane-tab-active-bg, var(--ui-editor-surface-background)));',
  '  box-shadow: none;',
  '  pointer-events: none;',
  '  user-select: none;',
  '  -webkit-app-region: no-drag;',
  '}',
  /* Core leaves data-active / aria-current on the chat being left until it
     fronts the new pane. While waiting, paint those as idle and let the ghost
     or the silently adopted tab wear the selected fill. */
  `:root[data-shell='portal'][${WAIT_ATTR}] [${STRIP_WAIT_ATTR}] [role='tab'][data-active='true']:not([${FRONT_ATTR}]) {`,
  '  background-color: transparent;',
  '  box-shadow: none;',
  '  color: var(--portal-nav-ink, var(--ui-text-tertiary));',
  '  font-weight: var(--portal-weight-regular, 400);',
  '}',
  `:root[data-shell='portal'][${WAIT_ATTR}] [${FRONT_ATTR}] {`,
  '  background-color: var(--portal-nav-fill-selected, var(--pane-tab-active-bg, var(--ui-editor-surface-background)));',
  '  box-shadow: none;',
  '  color: var(--portal-nav-ink-active, var(--ui-text-primary));',
  '  font-weight: var(--portal-weight-medium, 500);',
  '}',
  `:root[data-shell='portal'][${WAIT_ATTR}] .portal-session-row[${ROW_WAIT_ATTR}][aria-current='page']::after {`,
  '  opacity: 0;',
  '  box-shadow: none;',
  '}',
  `:root[data-shell='portal'][${WAIT_ATTR}] .portal-session-row[${ROW_WAIT_ATTR}][aria-current='page'] .portal-session-title {`,
  '  font-weight: var(--portal-weight-medium, 500);',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}] {`,
  '  flex: none;',
  '  width: 0.625rem;',
  '  height: 0.625rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.55;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  `:root[data-shell='portal'] [${GHOST_ATTR}] > [${LABEL_ATTR}] {`,
  '  min-width: 0;',
  '  overflow: hidden;',
  '  text-overflow: ellipsis;',
  '}',
  '@keyframes veneer-nc-veil { from { opacity: 0; } }',
  /* The cover over the chat being left: a pseudo-element on ChatView's root
     (already `relative isolate`). Opaque surface colour, so the old transcript
     is not shown while the new chat waits on session.create; pointer-events auto
     blocks clicks, and ensureWaiting sets `inert` on each covered surface so
     keyboard focus / typing cannot reach the hidden composer either. */
  `:root[data-shell='portal'][${WAIT_ATTR}] ${SURFACE_SEL}[${COVER_ATTR}]::before {`,
  '  content: "";',
  '  position: absolute;',
  '  inset: 0;',
  '  z-index: 40;',
  '  pointer-events: auto;',
  '  background-color: var(--portal-surface-stage, var(--ui-chat-surface-background));',
  '}',
  `:root[data-shell='portal'][${WAIT_ATTR}] ${SURFACE_SEL}[${COVER_ATTR}]::after {`,
  '  content: "";',
  '  position: absolute;',
  '  left: 50%;',
  '  top: 50%;',
  '  z-index: 41;',
  '  width: 1.25rem;',
  '  height: 1.25rem;',
  '  margin: -0.625rem 0 0 -0.625rem;',
  '  border-radius: 50%;',
  '  border: 2px solid var(--ui-text-tertiary, currentColor);',
  '  border-top-color: transparent;',
  '  pointer-events: none;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  `:root[data-shell='portal'] [${PILL_ATTR}] {`,
  '  position: fixed;',
  '  top: 0.625rem;',
  '  left: 50%;',
  '  z-index: 70;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  gap: 0.375rem;',
  '  padding: 0.25rem 0.625rem;',
  '  border-radius: 999px;',
  '  border: 1px solid var(--portal-stroke-floating, var(--ui-stroke-secondary));',
  '  background-color: var(--portal-surface-elevated, var(--ui-bg-tertiary));',
  '  color: var(--ui-text-secondary);',
  '  font-size: 0.6875rem;',
  '  font-weight: 500;',
  '  line-height: 1.4;',
  '  white-space: nowrap;',
  '  pointer-events: none;',
  '  user-select: none;',
  '  -webkit-app-region: no-drag;',
  '  box-shadow: var(--portal-shadow-floating, 0 4px 16px rgb(0 0 0 / 0.2));',
  '  transform: translateX(-50%);',
  '  animation: veneer-nc-veil 120ms ease-out;',
  '}',
  `:root[data-shell='portal'] [${PILL_ATTR}]::before {`,
  '  content: "";',
  '  flex: none;',
  '  width: 0.625rem;',
  '  height: 0.625rem;',
  '  border-radius: 50%;',
  '  border: 1.5px solid currentColor;',
  '  border-top-color: transparent;',
  '  opacity: 0.7;',
  '  animation: veneer-nc-spin 0.7s linear infinite;',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  `  :root[data-shell='portal'] [${PENDING_ATTR}]::after,`,
  `  :root[data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}],`,
  `  :root[data-shell='portal'][${WAIT_ATTR}] ${SURFACE_SEL}[${COVER_ATTR}]::after,`,
  `  :root[data-shell='portal'] [${PILL_ATTR}]::before,`,
  `  :root[data-shell='portal'] [${PILL_ATTR}] {`,
  '    animation: none;',
  '  }',
  '}',
  `:root[data-renderer-animations-paused] [${PENDING_ATTR}]::after,`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${GHOST_ATTR}] > [${SPIN_ATTR}],`,
  `:root[data-renderer-animations-paused][data-shell='portal'][${WAIT_ATTR}] ${SURFACE_SEL}[${COVER_ATTR}]::after,`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${PILL_ATTR}]::before,`,
  `:root[data-renderer-animations-paused][data-shell='portal'] [${PILL_ATTR}] {`,
  '  animation: none;',
  '}'
].join('\n')

// ── i18n ─────────────────────────────────────────────────────────────────
// `ghost` must equal the Portal draft placeholder core paints in the active
// locale (`i18n/redesign/*.ts` `sidebar.row.untitledPlaceholder`), because
// draftTabActive compares the active tab's label against it. The veneer shell
// registers every locale a module declares, so all bundled locales are carried
// here. The waiting pill is carried in every bundled locale too.

const MESSAGES = {
  zh: { ghost: '无标题对话', waiting: '正在打开新对话…' },
  en: { ghost: 'Untitled chat', waiting: 'Opening new chat…' },
  'zh-hant': { ghost: '未命名對話', waiting: '正在開啟新對話…' },
  ja: { ghost: '無題のチャット', waiting: '新しいチャットを開いています…' },
  ar: { ghost: 'محادثة بلا عنوان', waiting: 'جارٍ فتح محادثة جديدة…' },
  ru: { ghost: 'Чат без названия', waiting: 'Открываем новый чат…' },
  fr: { ghost: 'Discussion sans titre', waiting: 'Ouverture d’une nouvelle discussion…' },
  de: { ghost: 'Unbenannter Chat', waiting: 'Neuer Chat wird geöffnet…' },
  es: { ghost: 'Chat sin título', waiting: 'Abriendo un chat nuevo…' }
}

const FALLBACK_STRINGS = { ghost: '无标题对话', waiting: '正在打开新对话…' }

let i18nRef = null
let i18nOwner = null

/** Static DOM copy (the ghost label) has no React hook: use the module translator. */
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
  const locale = lang.toLowerCase()
  const bundle =
    (locale && MESSAGES[locale]) ||
    (locale.startsWith('zh-hant') || locale.startsWith('zh-tw') || locale.startsWith('zh-hk')
      ? MESSAGES['zh-hant']
      : locale.startsWith('zh')
        ? MESSAGES.zh
        : locale
          ? MESSAGES.en
          : FALLBACK_STRINGS)

  return (bundle && bundle[key]) || FALLBACK_STRINGS[key] || key
}

return {
  id: ID,
  name: 'New chat feedback',
  description:
    'Instant New chat switch: the click selects a loading new chat at once, and the cover lifts only when that chat is actually on screen.',
  messages: MESSAGES,
  register(ctx) {
    if (ctx.i18n) {
      i18nRef = ctx.i18n
      i18nOwner = ctx
    }

    if (typeof document === 'undefined') {
      return
    }

    // One element id, content rewritten on every register(): a hot reload
    // replaces the rules in place instead of stacking a second <style>.
    let style = document.getElementById(STYLE_ID)

    if (!style) {
      style = document.createElement('style')
      style.id = STYLE_ID
      document.head.appendChild(style)
    }

    style.textContent = CSS

    /** The pending click: `{ btn, clicked, ghost, leash, pill, seen, panes, alerts, route, inerted, timers, wasDraft, draftFront, anchor, surface, pane }`. */
    let session = null
    let observer = null
    let routeFrame = 0

    const stopRouteWatch = () => {
      if (routeFrame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(routeFrame)
      }

      routeFrame = 0
    }

    const startRouteWatch = () => {
      if (routeFrame || typeof requestAnimationFrame !== 'function') {
        return
      }

      // pushState does not fire a navigation event. Only poll the URL while
      // waiting. The observer already reports pane, tab and toast changes.
      let lastRoute = session.route
      const tick = () => {
        routeFrame = 0

        if (!session || !session.clicked) {
          return
        }

        const current = locationKey()
        if (current !== lastRoute || !observer || typeof MutationObserver !== 'function') {
          lastRoute = current
          watch()
        }

        if (session && session.clicked) {
          routeFrame = requestAnimationFrame(tick)
        }
      }

      routeFrame = requestAnimationFrame(tick)
    }

    /** NEW_CHAT_ROUTE is '/' (core keeps a new-chat draft on the root route). */
    const onNewChatRoute = () => {
      if (typeof window === 'undefined' || !window.location) {
        return false
      }

      const { hash, pathname } = window.location
      const raw = hash && hash !== '#' ? hash.replace(/^#/, '') : pathname || ''
      const path = (raw.split(/[?#]/)[0] || '/').replace(/\/+$/, '') || '/'

      return path === '/'
    }

    /** The whole routed location: any navigation (opening another chat, a page)
     *  means the click's screen is gone, so the pending presentation ends. */
    const locationKey = () => {
      if (typeof window === 'undefined' || !window.location) {
        return ''
      }

      const { hash, pathname, search } = window.location

      return `${pathname || ''}${search || ''}${hash || ''}`
    }

    /** The module targets portal-shell chrome only; the classic shell stays stock. */
    const portalShell = () =>
      Boolean(document.documentElement) &&
      typeof document.documentElement.getAttribute === 'function' &&
      document.documentElement.getAttribute('data-shell') === 'portal'

    /** A New-chat button's identity within its selector: its aria-label (the project's name) + group name. */
    const entryKey = btn => {
      const aria = btn && typeof btn.getAttribute === 'function' ? String(btn.getAttribute('aria-label') || '') : ''
      const group = btn && typeof btn.closest === 'function' ? btn.closest('[data-slot="portal-project-group"]') : null
      const name = group && typeof group.querySelector === 'function' ? group.querySelector('.portal-project-name') : null

      return `${aria}|${name ? String(name.textContent || '').trim() : ''}`
    }

    /** The strip's own "+" inside the column tablist the new chat lands in. */
    const findStripPlus = () => {
      const list = columnTablist()

      if (!list || !list.children || typeof list.children.length !== 'number') {
        return null
      }

      for (let i = 0; i < list.children.length; i += 1) {
        const child = list.children[i]

        if (!child || child.tagName !== 'SPAN' || typeof child.querySelector !== 'function') {
          continue
        }

        // A span-wrapped tab is not the strip "+".
        if (typeof child.hasAttribute === 'function' && (child.hasAttribute('data-tree-tab') || child.hasAttribute('data-slot'))) {
          continue
        }

        const btn = child.querySelector('button')

        if (btn) {
          return btn
        }
      }

      return null
    }

    const isFailureToast = node => {
      if (!node || typeof node.getAttribute !== 'function' || node.getAttribute('role') !== 'alert') {
        return false
      }

      if (
        typeof node.hasAttribute === 'function' &&
        (node.hasAttribute('data-sonner-toast') || node.hasAttribute('data-toast'))
      ) {
        return true
      }

      if (
        typeof node.closest === 'function' &&
        node.closest('[data-sonner-toaster], [data-toast-viewport], [data-hot-toast]')
      ) {
        return true
      }

      return /\btoast\b/i.test(String(node.getAttribute('class') || ''))
    }

    const alertNodes = () => {
      if (typeof document.querySelectorAll !== 'function') {
        return []
      }

      return [...document.querySelectorAll('[role="alert"]')].filter(isFailureToast)
    }

    /** Core answers a failed create with an error toast (role=alert): only a toast
     *  node that was NOT up at the click is new (a dismissed old toast must not mask it).
     *  Unrelated role=alert nodes (form errors, live regions) do not clear the wait. */
    const hasNewAlert = () => {
      if (!session || !session.alerts) {
        return false
      }

      for (const node of alertNodes()) {
        if (!session.alerts.has(node)) {
          return true
        }
      }

      return false
    }

    const sessionTabIds = () => {
      const ids = []

      if (typeof document.querySelectorAll !== 'function') {
        return ids
      }

      for (const tab of document.querySelectorAll(TAB_SEL)) {
        const id = String(tab.getAttribute('data-tree-tab') || '')

        if (id.indexOf(SESSION_PREFIX) === 0) {
          ids.push(id)
        }
      }

      return ids
    }

    /** The strip tab marked active (`data-active` on PaneTab, `aria-selected` as the twin). */
    const activeTab = list => {
      if (!list || typeof list.querySelectorAll !== 'function') {
        return null
      }

      for (const tab of list.querySelectorAll(TAB_SEL)) {
        if (
          tab &&
          typeof tab.getAttribute === 'function' &&
          (tab.getAttribute('data-active') === 'true' || tab.getAttribute('aria-selected') === 'true')
        ) {
          return tab
        }
      }

      return null
    }

    /** A chat column's active pane, keyed by zone. A new chat landing switches it
     *  even when the strip renders compact tabs (no `data-tree-tab` node). */
    const zonePaneSig = () => {
      const sig = []

      if (typeof document.querySelectorAll !== 'function') {
        return sig
      }

      for (const zone of document.querySelectorAll(ZONE_SEL)) {
        if (!zone || typeof zone.getAttribute !== 'function' || typeof zone.querySelector !== 'function') {
          continue
        }

        // Keep-alive pane hosts also carry data-tree-group, but never the zone's
        // active pane: skip them instead of walking every hosted pane.
        if (typeof zone.hasAttribute === 'function' && zone.hasAttribute('data-pane-host')) {
          continue
        }

        let chatZone = Boolean(zone.querySelector(SURFACE_SEL) || zone.querySelector(WORKSPACE_TAB_SEL))

        if (!chatZone && typeof zone.querySelectorAll === 'function') {
          for (const tab of zone.querySelectorAll(TAB_SEL)) {
            if (
              tab &&
              typeof tab.getAttribute === 'function' &&
              String(tab.getAttribute('data-tree-tab') || '').indexOf(SESSION_PREFIX) === 0
            ) {
              chatZone = true

              break
            }
          }
        }

        const pane = chatZone ? String(zone.getAttribute('data-zone-pane') || '') : ''

        if (pane) {
          sig.push(`${String(zone.getAttribute('data-tree-group') || '')}=${pane}`)
        }
      }

      return sig
    }

    /** The strip "+" sits on an untitled draft tab: core fronts that draft instead
     *  of creating one (no new tab, no pane switch, no route). The ghost label and
     *  core's Portal draft placeholder are the same localized copy. */
    const draftTabActive = btn => {
      const list = btn && typeof btn.closest === 'function' ? btn.closest(TABLIST_SEL) : null
      const tab = activeTab(list)

      if (!tab) {
        return false
      }

      const id = String(tab.getAttribute('data-tree-tab') || '')

      if (id !== 'workspace' && id.indexOf(SESSION_PREFIX) !== 0) {
        return false
      }

      const placeholder = translate('ghost').trim()

      if (!placeholder) {
        return false
      }

      const label = typeof tab.querySelector === 'function' ? tab.querySelector(LABEL_SEL) : null
      const text = String(label ? label.textContent : tab.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()

      return text === placeholder
    }

    /** Fallback when the click's column cannot be read from its zone: the strip
     *  hosting the workspace stack (compact chrome / older portals). */
    const targetTablist = () => {
      if (typeof document.querySelectorAll !== 'function') {
        return null
      }

      const strips = document.querySelectorAll(STRIP_SEL)

      for (const strip of strips) {
        if (typeof strip.querySelector !== 'function' || !strip.querySelector(WORKSPACE_TAB_SEL)) {
          continue
        }

        const list = strip.querySelector(TABLIST_SEL)

        if (list) {
          return list
        }
      }

      // A tile docked away from the workspace, or a strip whose workspace tab is
      // hidden: the strip whose active tab is a conversation tile.
      for (const strip of strips) {
        if (typeof strip.querySelector !== 'function' || typeof strip.querySelectorAll !== 'function') {
          continue
        }

        let activeSession = false

        for (const tab of strip.querySelectorAll(TAB_SEL)) {
          const id = String(tab.getAttribute('data-tree-tab') || '')

          if (id.indexOf(SESSION_PREFIX) === 0 && tab.getAttribute('data-active') === 'true') {
            activeSession = true

            break
          }
        }

        const list = activeSession ? strip.querySelector(TABLIST_SEL) : null

        if (list) {
          return list
        }
      }

      return null
    }

    /** Visible chat surfaces in document order. Keep-alive tabs stay mounted
     *  under `data-pane-hidden`, so a document-wide query would otherwise pick
     *  a background conversation. */
    const visibleChatSurfaces = () => {
      const out = []

      if (typeof document.querySelectorAll !== 'function') {
        return out
      }

      for (const el of document.querySelectorAll(SURFACE_SEL)) {
        if (!el) {
          continue
        }

        if (typeof el.closest === 'function' && el.closest(HIDDEN_PANE_SEL)) {
          continue
        }

        out.push(el)
      }

      return out
    }

    /** Core leaves `data-chat-unfocused` off the focused (or hovered) chat
     *  column: that column is where a sidebar click's new tab docks. */
    const focusedChatSurface = () => {
      const surfaces = visibleChatSurfaces()

      for (const el of surfaces) {
        if (typeof el.hasAttribute !== 'function' || !el.hasAttribute(UNFOCUSED_ATTR)) {
          return el
        }
      }

      return surfaces[0] || null
    }

    /** A keep-alive pane host also carries `data-tree-group`: step out of it to
     *  the enclosing chat column. */
    const zoneOf = node => {
      if (!node || typeof node.closest !== 'function') {
        return null
      }

      let zone = node.closest(ZONE_SEL)

      for (let i = 0; i < 8 && zone; i += 1) {
        if (typeof zone.hasAttribute !== 'function' || !zone.hasAttribute('data-pane-host')) {
          return zone
        }

        const up = zone.parentNode

        zone = up && typeof up.closest === 'function' ? up.closest(ZONE_SEL) : null
      }

      return null
    }

    /** The column a click started from: the strip "+"'s own column, or the
     *  focused chat surface's column for a sidebar entry. */
    const originZone = (btn, sel) => {
      if (sel === null) {
        return zoneOf(btn)
      }

      return zoneOf(focusedChatSurface())
    }

    /** The visible chat surface of the click's own column (null while that
     *  column's old pane is hidden and the new one has not mounted yet). */
    const columnSurface = () => {
      const zone = session && session.zone

      if (!zone || zone.isConnected === false) {
        return focusedChatSurface()
      }

      if (typeof zone.querySelectorAll !== 'function') {
        return null
      }

      for (const el of zone.querySelectorAll(SURFACE_SEL)) {
        if (!el || (typeof el.closest === 'function' && el.closest(HIDDEN_PANE_SEL))) {
          continue
        }

        if (zoneOf(el) === zone) {
          return el
        }
      }

      return null
    }

    /** The tablist the click's new chat lands in: its own column's strip, or the
     *  workspace strip when the click has no readable column (compact chrome). */
    const columnTablist = () => {
      const zone = session && session.zone

      if (zone && zone.isConnected !== false) {
        if (typeof zone.querySelectorAll !== 'function') {
          return null
        }

        for (const strip of zone.querySelectorAll(STRIP_SEL)) {
          if (!strip || typeof strip.querySelector !== 'function' || zoneOf(strip) !== zone) {
            continue
          }

          const list = strip.querySelector(TABLIST_SEL)

          if (list) {
            return list
          }
        }

        return null
      }

      return targetTablist()
    }

    /** The tabs of the click's own column strip (document-wide without a column). */
    const columnTabNodes = () => {
      const zone = session && session.zone

      if (!zone || zone.isConnected === false) {
        return typeof document.querySelectorAll === 'function' ? document.querySelectorAll(TAB_SEL) : []
      }

      const list = columnTablist()

      if (list && typeof list.querySelectorAll === 'function') {
        return list.querySelectorAll(TAB_SEL)
      }

      return typeof zone.querySelectorAll === 'function' ? zone.querySelectorAll(TAB_SEL) : []
    }

    const surfaceAnchor = surface =>
      surface && typeof surface.getAttribute === 'function' ? String(surface.getAttribute(ANCHOR_ATTR) || '') : ''

    const surfaceLoading = surface =>
      Boolean(surface && typeof surface.hasAttribute === 'function' && surface.hasAttribute(SWITCHING_ATTR))

    /** The click column's active pane id (`workspace` or `session-tile:<id>`). */
    const columnPane = () => {
      const list = columnTablist()
      const tab = activeTab(list)
      const tabId = tab && typeof tab.getAttribute === 'function' ? String(tab.getAttribute('data-tree-tab') || '') : ''

      if (tabId === 'workspace' || tabId.indexOf(SESSION_PREFIX) === 0) {
        return tabId
      }

      const zone = session && session.zone

      if (zone && typeof zone.getAttribute === 'function') {
        const pane = String(zone.getAttribute('data-zone-pane') || '')

        return pane === 'workspace' || pane.indexOf(SESSION_PREFIX) === 0 ? pane : ''
      }

      if (typeof document.querySelectorAll !== 'function') {
        return ''
      }

      for (const el of document.querySelectorAll(ZONE_SEL)) {
        if (!el || typeof el.getAttribute !== 'function' || typeof el.hasAttribute !== 'function') {
          continue
        }

        if (el.hasAttribute('data-pane-host')) {
          continue
        }

        const pane = String(el.getAttribute('data-zone-pane') || '')

        if (pane === 'workspace' || pane.indexOf(SESSION_PREFIX) === 0) {
          return pane
        }
      }

      return ''
    }

    const makeGhost = () => {
      const ghost = document.createElement('div')
      ghost.setAttribute(GHOST_ATTR, '')
      ghost.setAttribute('aria-hidden', 'true')

      const spin = document.createElement('span')
      spin.setAttribute(SPIN_ATTR, '')
      ghost.appendChild(spin)

      const label = document.createElement('span')
      label.setAttribute(LABEL_ATTR, '')
      label.textContent = translate('ghost')
      ghost.appendChild(label)

      return ghost
    }

    const ensureGhost = () => {
      if (!session || !session.clicked || !portalShell()) {
        return
      }

      if (session.ghost && session.ghost.parentNode) {
        return
      }

      const list = columnTablist()

      if (!list) {
        return
      }

      if (!session.ghost) {
        session.ghost = makeGhost()
      }

      list.appendChild(session.ghost)
    }

    /** The silently adopted tab, if core has already inserted it. */
    const landedTab = () => {
      if (!session || !session.seen || typeof document.querySelectorAll !== 'function') {
        return null
      }

      for (const tab of columnTabNodes()) {
        const id = String(tab.getAttribute('data-tree-tab') || '')

        if (id.indexOf(SESSION_PREFIX) === 0 && !session.seen.has(id)) {
          return tab
        }
      }

      return null
    }

    const clearFront = () => {
      if (typeof document.querySelectorAll !== 'function') {
        return
      }

      for (const tab of document.querySelectorAll(`[${FRONT_ATTR}]`)) {
        if (tab && typeof tab.removeAttribute === 'function') {
          tab.removeAttribute(FRONT_ATTR)
        }
      }
    }

    /** Once the real tab exists, it takes the selected look; the ghost steps aside. */
    const ensureFront = tab => {
      if (!tab || typeof tab.setAttribute !== 'function') {
        return
      }

      if (!tab.hasAttribute(FRONT_ATTR)) {
        tab.setAttribute(FRONT_ATTR, '')
      }

      if (session.ghost && typeof session.ghost.remove === 'function') {
        session.ghost.remove()
      }
    }

    /**
     * The rest of the waiting presentation: the root attribute that veils
     * every chat surface, and the "Opening new chat…" pill on <body> (body is
     * outside React's tree, so commits cannot drop the pill).
     */
    const ensureWaiting = () => {
      if (!session || !session.clicked || !portalShell()) {
        return
      }

      const root = document.documentElement

      if (root && typeof root.setAttribute === 'function' && !root.hasAttribute(WAIT_ATTR)) {
        root.setAttribute(WAIT_ATTR, '')
      }

      // Cover only the chat column the click started from (or its remount).
      // A second visible pane stays interactive.
      const surface = columnSurface()

      if (session.covered && session.covered !== surface && typeof session.covered.removeAttribute === 'function') {
        session.covered.removeAttribute(COVER_ATTR)
      }

      if (surface && typeof surface.setAttribute === 'function') {
        surface.setAttribute(COVER_ATTR, '')
        session.covered = surface
      }

      const list = columnTablist()
      const strip =
        list && typeof list.closest === 'function' ? list.closest(STRIP_SEL) : list && list.parentNode

      if (session.strip && session.strip !== strip && typeof session.strip.removeAttribute === 'function') {
        session.strip.removeAttribute(STRIP_WAIT_ATTR)
      }

      if (strip && typeof strip.setAttribute === 'function') {
        strip.setAttribute(STRIP_WAIT_ATTR, '')
        session.strip = strip
      }

      const row =
        typeof document.querySelector === 'function'
          ? document.querySelector('.portal-session-row[aria-current="page"]')
          : null

      if (session.row && session.row !== row && typeof session.row.removeAttribute === 'function') {
        session.row.removeAttribute(ROW_WAIT_ATTR)
      }

      if (row && typeof row.setAttribute === 'function') {
        row.setAttribute(ROW_WAIT_ATTR, '')
        session.row = row
      }

      // The cover only blocks pointers (CSS); take the covered chat out of the
      // tab order too, so keystrokes cannot reach its hidden composer. Record
      // only nodes WE made inert: a core-owned inert is never removed on reset.
      if (!(session.inerted instanceof Set)) {
        session.inerted = new Set(Array.isArray(session.inerted) ? session.inerted : [])
      }

      if (surface && !session.inerted.has(surface)) {
        if (typeof surface.hasAttribute === 'function' && typeof surface.setAttribute === 'function') {
          if (!surface.hasAttribute('inert')) {
            surface.setAttribute('inert', '')
            session.inerted.add(surface)
          }
        }
      }

      if (session.pill && session.pill.parentNode) {
        return
      }

      const host = document.body || document.documentElement

      if (!host || typeof host.appendChild !== 'function') {
        return
      }

      if (!session.pill) {
        const pill = document.createElement('div')

        pill.setAttribute(PILL_ATTR, '')
        pill.setAttribute('aria-hidden', 'true')
        pill.textContent = translate('waiting')
        session.pill = pill
      }

      host.appendChild(session.pill)
    }

    const reset = () => {
      const current = session

      if (!current) {
        return
      }

      session = null
      stopRouteWatch()

      for (const cancel of current.timers) {
        try {
          if (typeof cancel === 'function') {
            cancel()
          }
        } catch (error) {
          // best-effort teardown
        }
      }

      if (current.ghost && typeof current.ghost.remove === 'function') {
        current.ghost.remove()
      }

      clearFront()

      if (current.pill && typeof current.pill.remove === 'function') {
        current.pill.remove()
      }

      if (current.inerted) {
        for (const el of current.inerted) {
          try {
            if (el && typeof el.removeAttribute === 'function') {
              el.removeAttribute('inert')
            }
          } catch (error) {
            // best-effort teardown
          }
        }
      }

      for (const [node, attr] of [
        [current.covered, COVER_ATTR],
        [current.strip, STRIP_WAIT_ATTR],
        [current.row, ROW_WAIT_ATTR]
      ]) {
        try {
          if (node && typeof node.removeAttribute === 'function') {
            node.removeAttribute(attr)
          }
        } catch (error) {
          // best-effort teardown
        }
      }

      const root = document.documentElement

      if (root && typeof root.removeAttribute === 'function') {
        root.removeAttribute(WAIT_ATTR)
      }

      if (current.btn && typeof current.btn.removeAttribute === 'function') {
        current.btn.removeAttribute(PENDING_ATTR)
      }
    }

    /**
     * The pending entry's button, re-resolved after a re-render: same selector
     * AND same identity (a bare querySelector would pick the first project
     * "+" in document order, i.e. a different project's row). The strip "+"
     * has no selector and is re-found structurally.
     */
    const findEntryButton = () => {
      if (session.sel === null) {
        return findStripPlus()
      }

      if (typeof document.querySelectorAll !== 'function') {
        return null
      }

      for (const btn of document.querySelectorAll(session.sel)) {
        if (entryKey(btn) === session.ident) {
          return btn
        }
      }

      return null
    }

    /** A re-render can replace an entry's button under a pending click. */
    const keepRow = () => {
      if (!session || !session.btn || session.btn.isConnected !== false) {
        return
      }

      const fresh = findEntryButton()

      if (!fresh) {
        return
      }

      session.btn = fresh

      if (typeof fresh.setAttribute === 'function') {
        fresh.setAttribute(PENDING_ATTR, '')
      }
    }

    const arm = (btn, sel) => {
      if (session) {
        return
      }

      session = { btn, sel: sel === undefined ? BTN_SEL : sel, ident: entryKey(btn), alerts: null, anchor: '', clicked: false, covered: null, draftFront: false, ghost: null, inerted: new Set(), leash: null, pane: '', panes: '', pill: null, route: '', row: null, seen: null, strip: null, surface: null, timers: [], wasDraft: false, zone: null }

      if (btn && typeof btn.setAttribute === 'function') {
        btn.setAttribute(PENDING_ATTR, '')
      }

      // A press that never becomes a click (dragged off the row) must not leave
      // the spinner behind.
      session.leash = ctx.setTimeout(() => {
        if (session && !session.clicked) {
          reset()
        }
      }, PRESS_MS)

      if (typeof session.leash === 'function') {
        session.timers.push(session.leash)
      }
    }

    /** A session-tile the click had not already seen: the new chat's own pane. */
    const isNewSessionPane = id =>
      Boolean(session && session.seen && id && id.indexOf(SESSION_PREFIX) === 0 && !session.seen.has(id))

    /**
     * The new chat is actually on screen. A new tab in the strip is NOT enough:
     * core adopts the tile without fronting it, so the previous conversation
     * can still be the visible pane for a frame (or longer). A profile /
     * gateway switch for another agent (fronter → reviewer) also remounts the
     * current surface and may rewrite `?profile=` or `#/` before the new tab
     * exists — that is not arrival either. Arrival is the visible chat becoming
     * a session-tile the click had not seen, or an in-place draft on the
     * workspace the click started from.
     */
    const arrived = () => {
      if (!session || !session.seen) {
        return false
      }

      const surface = columnSurface()

      if (surface) {
        if (surfaceLoading(surface)) {
          return false
        }

        // Same chat, new DOM node: a profile switch remounts ChatView. Keep
        // covering and track the replacement surface.
        if (session.surface && surface !== session.surface) {
          session.surface = surface
        }

        const anchor = surfaceAnchor(surface)
        const pane = columnPane()

        if (isNewSessionPane(anchor) || isNewSessionPane(pane)) {
          return true
        }

        // The user left for another already-open chat: the visible identity
        // changed, so the pending new-chat presentation ends.
        if (session.anchor && anchor && anchor !== session.anchor) {
          return true
        }

        if (session.pane && pane && pane !== session.pane) {
          return true
        }

        // In-place draft: the click started on the workspace, and that same
        // workspace is still showing after the route became `/`.
        if (
          session.pane === 'workspace' &&
          pane === 'workspace' &&
          locationKey() !== session.route &&
          onNewChatRoute()
        ) {
          return true
        }

        return false
      }

      // The click started on a chat surface: keep covering while the old pane
      // is hidden and the new one has not mounted yet. Falling through to
      // "tab landed" here would uncover a blank column or the previous chat.
      if (session.surface) {
        return false
      }

      // No chat surface in the document (compact chrome, a test harness):
      // fall back to pane / route / tab, which is all there is to observe.
      if (locationKey() !== session.route) {
        return true
      }

      if (zonePaneSig().join('\n') !== session.panes) {
        return true
      }

      return Boolean(landedTab())
    }

    const startClick = (btn, sel, event) => {
      if (session && !session.clicked && !sameEntry({ btn, sel })) {
        reset()
      }

      if (!session) {
        arm(btn, sel)
      }

      if (!session || session.clicked) {
        return
      }

      session.clicked = true
      session.route = locationKey()
      startRouteWatch()
      session.wasDraft = onNewChatRoute()
      session.seen = new Set(sessionTabIds())
      session.panes = zonePaneSig().join('\n')
      session.alerts = new Set(alertNodes())
      session.draftFront = session.sel === null && draftTabActive(btn)
      session.zone = originZone(btn, sel)
      session.surface = columnSurface()
      session.anchor = surfaceAnchor(session.surface)
      session.pane = columnPane()

      // An unmodified click on the SIDEBAR New chat row while the route already
      // names a draft cannot stack a tab (core's newChatOpensNewTab needs
      // mainChatOccupied): it is the local draft reset, which lands in a frame
      // or two — no spinner or ghost to keep. A ⌘/⌃-click still stacks. Agent
      // / project "+" is never stood down here: a click on another agent's
      // "+" (fronter draft → reviewer) switches owner and waits on the
      // gateway, even when the route already names a draft. The tab-strip "+"
      // has no `sel`; its untitled-draft case is `draftFront`.
      const modified = Boolean(event && (event.ctrlKey || event.metaKey))

      if (session.sel === BTN_SEL && session.wasDraft && !modified) {
        reset()

        return
      }

      // Already on an untitled draft: core fronts it, nothing to wait for.
      if (session.draftFront) {
        reset()

        return
      }

      if (session.leash) {
        session.leash()
        session.leash = null
      }

      // Paint on the click itself: the old chat must not stay on screen while
      // session.create is in flight.
      ensureGhost()
      ensureWaiting()

      session.timers.push(
        ctx.setTimeout(() => {
          if (session) {
            reset()
          }
        }, LIMIT_MS)
      )
    }

    /** The strip's own "+" (new chat tab): a button in a span directly under the tablist. */
    const stripNewTabButton = target => {
      if (!target || typeof target.closest !== 'function') {
        return null
      }

      const btn = target.closest('button')

      if (!btn) {
        return null
      }

      const wrap = btn.parentElement
      const list = wrap ? wrap.parentElement : null

      if (!wrap || !list || wrap.tagName !== 'SPAN' || typeof list.getAttribute !== 'function') {
        return null
      }

      if (list.getAttribute('role') !== 'tablist' || typeof list.closest !== 'function' || !list.closest(STRIP_SEL)) {
        return null
      }

      // A span-wrapped tab (now or later) is not the strip "+".
      if (wrap.hasAttribute('data-tree-tab') || wrap.hasAttribute('data-slot')) {
        return null
      }

      // tree-group picks the "+" action from the ACTIVE pane: a Browser
      // (preview-tile) pane's "+" mints another Browser tab, not a new chat.
      const active = activeTab(list)
      const activeId = active ? String(active.getAttribute('data-tree-tab') || '') : ''

      if (activeId.indexOf(PREVIEW_PREFIX) === 0) {
        return null
      }

      return btn
    }

    /**
     * The New-chat entry `target` sits in: the sidebar row
     * (`button.portal-new-session-main`), a project row's "+"
     * (`button.portal-project-new`), an empty project's New chat row
     * (`button.portal-project-empty-new`), an agent card's New chat "+"
     * (`button.portal-agent-new`), or the tab-strip "+" (`sel` null —
     * it has no stable selector). Returns `{ btn, sel }`.
     */
    const matchedButton = target => {
      if (!target || typeof target.closest !== 'function' || !portalShell()) {
        return null
      }

      for (let i = 0; i < BTN_SELS.length; i += 1) {
        const btn = target.closest(BTN_SELS[i])

        if (btn) {
          return { btn, sel: BTN_SELS[i] }
        }
      }

      const plus = stripNewTabButton(target)

      return plus ? { btn: plus, sel: null } : null
    }

    /** Whether `hit` is the entry the pending click already started. */
    const sameEntry = hit => {
      if (!session || !session.btn) {
        return false
      }

      if (hit.btn === session.btn) {
        return true
      }

      if (session.btn.isConnected !== false || hit.sel !== session.sel) {
        return false
      }

      // The button was replaced by a re-render: match the entry it stands for.
      return hit.sel === null ? hit.btn === findStripPlus() : entryKey(hit.btn) === session.ident
    }

    const onDown = event => {
      if (event && typeof event.button === 'number' && event.button !== 0) {
        return
      }

      const hit = matchedButton(event && event.target)

      if (!hit) {
        return
      }

      // A press that never became a click (cancelled or dragged off) must not
      // hold the next entry's press hostage: the new entry re-arms from scratch.
      if (session && !session.clicked && !sameEntry(hit)) {
        reset()
      }

      arm(hit.btn, hit.sel)
    }

    const onRelease = event => {
      if (!session || session.clicked) {
        return
      }

      const hit = matchedButton(event && event.target)

      if (!hit || !sameEntry(hit)) {
        reset()
      }
    }

    const onClick = event => {
      const hit = matchedButton(event && event.target)

      if (!hit) {
        return
      }

      // A create for this entry is already in flight: swallow the repeat click in
      // the capture phase so core's onClick cannot mint a second "Untitled chat"
      // tab (the project "+" and the strip "+" are not single-flighted in core).
      if (session && session.clicked && sameEntry(hit)) {
        if (event) {
          if (typeof event.preventDefault === 'function') {
            event.preventDefault()
          }

          if (typeof event.stopPropagation === 'function') {
            event.stopPropagation()
          }

          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation()
          }
        }

        return
      }

      startClick(hit.btn, hit.sel, event)
    }

    // Idle: the observer callback returns on its first line (no DOM reads).
    // Pending: one small tab scan per mutation batch, only until the new chat
    // is actually on screen (<= 8 s).
    const watch = () => {
      if (!session) {
        return
      }

      if (!portalShell()) {
        reset()

        return
      }

      keepRow()

      if (!session.clicked) {
        return
      }

      // Core answers a failed create with an error toast (role=alert): any
      // toast node that was not up at the click drops the pending state at
      // once, so the next click retries instead of being swallowed.
      if (hasNewAlert()) {
        reset()

        return
      }

      if (arrived()) {
        reset()

        return
      }

      // The real tab can land in the strip before the pane fronts: it takes
      // the selected look, the ghost steps aside, and the cover stays until
      // the new chat is the visible surface.
      const tab = landedTab()
      if (tab) {
        ensureFront(tab)
      } else {
        ensureGhost()
      }

      ensureWaiting()
    }

    const newchatWatch = {
      subtree: true,
      childList: true,
      elementsOnly: true,
      attributes: true,
      attributeFilter: [
        'data-shell', 'data-zone-pane', 'data-pane-hidden', 'data-session-anchor', 'data-session-switching',
        'data-active', 'data-tree-tab', 'data-chat-unfocused', 'aria-selected', 'aria-current', 'role'
      ]
    }

    if (typeof ctx.observeMutations === 'function') {
      observer = { disconnect: ctx.observeMutations(watch, newchatWatch) }
    } else if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(watch)
      observer.observe(document.documentElement || document.body, newchatWatch)
    }

    ctx.addEventListener(document, 'pointerdown', onDown, true)
    ctx.addEventListener(document, 'click', onClick, true)
    ctx.addEventListener(document, 'pointerup', onRelease, true)
    ctx.addEventListener(document, 'pointercancel', onRelease, true)

    const onRoute = () => {
      if (session && session.clicked) {
        watch()
      }
    }

    if (typeof window !== 'undefined') {
      ctx.addEventListener(window, 'hashchange', onRoute)
      ctx.addEventListener(window, 'popstate', onRoute)
    }

    if (typeof ctx.onDispose === 'function') {
      ctx.onDispose(() => {
        if (i18nOwner === ctx) {
          i18nOwner = null
          i18nRef = null
        }

        reset()
        observer?.disconnect()
        observer = null
        style.remove()
      })
    }
  }
}
}

// ── module: tabs (factory scope) ───────────────
function createTabsModule() {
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

return {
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
}

// ── module: quick-commands (factory scope) ───────────────
function createQuickCommandsModule() {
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

return {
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
}
