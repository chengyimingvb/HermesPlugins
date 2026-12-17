/**
 * veneer — one appearance bundle for the Hermes desktop UI.
 *
 * Four independent modules live in sibling sources and are concatenated into
 * one factory-scoped bundle by tools/build-veneer.mjs:
 *
 *   layout  — bubble spans the conversation column (bubble-layout)
 *   process — running turn collapsed into one live status line (bubble-process)
 *   sidebar — sidebar outline / project chat fold / running effects (sidebar-toolkit)
 *   fade    — transcript fades in when switching chats (chat-switch-fade)
 *
 * Each module keeps its own lexical scope (a factory function), its own
 * Settings page, its own preferences and its own teardown. The veneer Settings
 * page (Settings ▸ Plugins ▸ Veneer) carries the four switches: turning one off
 * disposes only that module's registrations, observers, timers and <style>.
 *
 * Preferences: each module's record is stored under `<ns>.prefs` in the veneer
 * plugin's storage (`hermes.plugin.veneer.<ns>.prefs`). On first read a missing
 * record falls back to the legacy standalone plugin's key
 * (`hermes.plugin.<legacy-id>.prefs`), so tuned values survive the merge.
 *
 * No core edit. Disable the plugin to restore stock behaviour.
 *
 * Plain ESM, loaded uncompiled. Only react / react/jsx-runtime /
 * @hermes/plugin-sdk resolve as bare specifiers.
 */

import { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { atom, Button, Checkbox, host, usePluginI18n, useValue } from '@hermes/plugin-sdk'

const VENEER_ID = 'veneer'

// ── module registry ────────────────────────────────────────────────────────
// Namespaces are the storage and i18n key prefixes; legacyId is the standalone
// plugin whose stored prefs are read until a module saves its own record.

const MODULE_NS = ['layout', 'process', 'sidebar', 'fade']
const LEGACY_PLUGIN = {
  layout: 'bubble-layout',
  process: 'bubble-process',
  sidebar: 'sidebar-toolkit',
  fade: 'chat-switch-fade'
}
const SWITCH_KEY = 'switches'
const SWITCH_DEFAULTS = { layout: true, process: true, sidebar: true, fade: true }

const VENEER_MESSAGES = {
  zh: {
    intro: '四个外观功能合在一个插件里。关闭某一个只会停用它自己的样式、监听和设置页，其余保持运行；各功能的细项设置在自己的页面里。',
    switches: {
      layout: {
        label: '气泡布局（铺满对话列）',
        hint: '用户气泡占满对话列、文字左对齐，气泡底色随强调色混色；细项在「Bubble layout」页。'
      },
      process: {
        label: '运行过程折叠成一行',
        hint: '运行中一轮隐藏工具行/思考行，在气泡下方显示一行实时动作、步数与计时；细项在「Bubble process」页。'
      },
      sidebar: {
        label: '侧边栏修复与增强',
        hint: 'Agent 卡片描边、项目内旧对话折叠、鼠标点击后的状态显示、Agent 运行中流光；细项在「Sidebar toolkit」页。'
      },
      fade: {
        label: '切换对话淡入',
        hint: '切换对话时对话区淡入（可加上浮）；细项在「Chat switch fade」页。'
      }
    },
    button: { save: '保存', reset: '恢复默认' },
    toast: { saved: '已保存' }
  },
  en: {
    intro:
      'Four appearance features in one plugin. Turning one off disposes only its own styles, listeners and settings page; the rest keep running. Per-feature knobs live on their own pages.',
    switches: {
      layout: {
        label: 'Bubble layout (full column)',
        hint: 'User bubble spans the conversation column, left-aligned, fill mixed with the accent; knobs on the Bubble layout page.'
      },
      process: {
        label: 'Running turn as one line',
        hint: 'Hides the live turn tool/thinking rows and shows one live activity line (action, step, timers); knobs on the Bubble process page.'
      },
      sidebar: {
        label: 'Sidebar fixes and enhancements',
        hint: 'Agent card outline, project chat fold, mouse-click-safe status, running-agent arc; knobs on the Sidebar toolkit page.'
      },
      fade: {
        label: 'Chat switch fade',
        hint: 'Fades (optionally lifts) the transcript when switching chats; knobs on the Chat switch fade page.'
      }
    },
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

function VeneerSettingsPage() {
  const rawT = usePluginI18n(VENEER_ID)
  const t = (key, ...args) => rawT(`veneer.${key}`, ...args)
  const saved = useValue($switches)
  const [draft, setDraft] = useState(saved)

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('intro') }),
      ...MODULE_NS.map(ns =>
        jsxs(
          'div',
          {
            className: 'flex flex-col gap-1',
            children: [
              jsxs('label', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Checkbox, {
                    checked: Boolean(draft[ns]),
                    onCheckedChange: value => setDraft(previous => ({ ...previous, [ns]: value === true }))
                  }),
                  jsx('span', { className: 'text-xs font-medium', children: t(`switches.${ns}.label`) })
                ]
              }),
              jsx('span', { className: 'text-xs', style: MUTED, children: t(`switches.${ns}.hint`) })
            ]
          },
          ns
        )
      ),
      jsxs('div', {
        className: 'flex gap-2 pt-1',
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
  if (typeof window === 'undefined' || !window.localStorage) {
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

function createModuleScope(ctx, ns, legacyId, offs) {
  const remember = off => {
    if (typeof off === 'function') {
      offs.push(off)
    }

    return off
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

      if (prop === 'registerSettingsPage') {
        return page => remember(target.registerSettingsPage(page))
      }

      if (prop === 'onEvent') {
        return (type, listener) => remember(target.onEvent(type, listener))
      }

      if (prop === 'onRequest') {
        return (name, handler) => remember(target.onRequest(name, handler))
      }

      if (prop === 'setTimeout') {
        return (fn, ms) => remember(target.setTimeout(fn, ms))
      }

      if (prop === 'setInterval') {
        return (fn, ms) => remember(target.setInterval(fn, ms))
      }

      if (prop === 'addEventListener') {
        return (element, type, listener, options) => remember(target.addEventListener(element, type, listener, options))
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
  description: 'One appearance bundle for the desktop UI — bubble layout, running-turn process line, sidebar fixes and chat-switch fade, each behind its own switch, settings page and teardown.',
  register(ctx) {
    veneerStore = ctx.storage
    $switches.set(readSwitches())

    const modules = {
      layout: createBubbleLayoutModule(),
      process: createBubbleProcessModule(),
      sidebar: createSidebarToolkitModule(),
      fade: createChatSwitchFadeModule()
    }

    if (ctx.i18n && typeof ctx.i18n.register === 'function') {
      const zh = { veneer: VENEER_MESSAGES.zh }
      const en = { veneer: VENEER_MESSAGES.en }

      for (const ns of MODULE_NS) {
        const messages = modules[ns].messages

        if (messages) {
          zh[ns] = messages.zh
          en[ns] = messages.en
        }
      }

      ctx.i18n.register({ zh, en })
    }

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs',
        title: 'Veneer',
        icon: 'paintcan',
        order: 70,
        render: () => jsx(VeneerSettingsPage, {})
      })
    }

    const active = new Map()

    const stopModule = ns => {
      const offs = active.get(ns)

      if (!offs) {
        return
      }

      active.delete(ns)

      for (const off of offs.reverse()) {
        try {
          off()
        } catch (error) {
          // best-effort teardown
        }
      }
    }

    const startModule = ns => {
      if (active.has(ns)) {
        return
      }

      const offs = []
      const scope = createModuleScope(ctx, ns, LEGACY_PLUGIN[ns], offs)

      try {
        modules[ns].register(scope)
        active.set(ns, offs)
      } catch (error) {
        console.warn(`[veneer] ${ns} failed to start`, error instanceof Error ? error.message : error)

        for (const off of offs.reverse()) {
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
      })
    }
  }
}
