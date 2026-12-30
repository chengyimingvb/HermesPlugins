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

import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, Button, Checkbox, host, usePluginI18n, useValue } from '@hermes/plugin-sdk'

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
