/**
 * plugin-importer — 从指定本地目录批量导入插件（桌面半边 + Python 半边）。
 *
 * Settings ▸ Plugins ▸ Plugin importer 提供：目录输入框（记住上次目录到
 * ctx.storage）、「选择目录…」按钮（ctx.os.pickOpenPath 透传 directories: true，
 * 走 Electron 的 selectPaths 目录对话框）、Profile 勾选列表（GET /profiles，
 * 默认全选）与「导入全部插件」按钮。导入请求 POST 到自己后端
 * /import（dashboard/plugin_api.py）：扫描目录下每个含 plugin.yaml 的子目录，
 * 桌面半边复制到 <根 HERMES_HOME>/desktop-plugins/<name>/（全局共用，应用
 * fs-watch 自动加载/重载），Python 半边只复制到勾选的 profile 的 plugins/<name>/
 * 并逐个写入各自 plugins.enabled（同名覆盖）。结果逐条列出两半的复制状态（Python
 * 半边逐 profile）、启用失败与被忽略的子目录。
 *
 * 桌面端插件开关（localStorage 里的 pluginDecisions）SDK 只读、核心明确不让
 * 插件互相关开关：若某个桌面半边此前被用户手动关掉，界面会提示去
 * Capabilities ▸ Plugins 重新打开。默认启用（defaultEnabled 未为 false）的新
 * 插件目录复制到位后由应用加载器自动加载。
 *
 * Plain ESM, loaded uncompiled. No bare imports beyond `@hermes/plugin-sdk`,
 * `react` and `react/jsx-runtime`.
 */

import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { Button, Checkbox, host, Input, usePluginI18n } from '@hermes/plugin-sdk'

const ID = 'plugin-importer'
const PREF_KEY = 'lastDir'

const MUTED = { color: 'var(--ui-text-tertiary)' }
const ERROR_STYLE = { color: 'var(--ui-text-error, var(--ui-text-tertiary))' }
const MONO = { fontFamily: 'var(--font-mono, ui-monospace)' }

const MESSAGES = {
  zh: {
    settings: {
      intro:
        '从本地目录批量导入插件：扫描目录下每个含 plugin.yaml 的子目录，两半都导（桌面半边 → 全局 desktop-plugins，Python 半边 → 勾选的 profile 的 plugins 并启用），同名覆盖。',
      dirLabel: '插件目录',
      dirPlaceholder: '例如 D:\\GitTools\\HermesPlugins',
      dirHint: '目录下每个插件是独立子目录（含 plugin.yaml）。导入后桌面半边由应用自动加载，Python 半边由网关重新发现。',
      profilesLabel: '安装到的 Profile（Python 半边）',
      profilesHint: '只把 Python 半边装进勾选的 Profile；桌面半边始终写入全局 desktop-plugins，所有 Profile 共用。',
      profilesLoading: '读取 Profile 列表…',
      profilesEmpty: '没有可选的 Profile',
      profilesFailed: '读取 Profile 列表失败',
      profilesFallback: '导入按旧行为只装当前 Profile',
      profileCurrent: '当前'
    },
    button: { browse: '选择目录…', picking: '选择中…', import: '导入全部插件' },
    picker: { title: '选择插件目录' },
    status: {
      importing: '导入中…',
      done: n => `已处理 ${n} 个插件`,
      doneWithErrors: (n, e) => `已处理 ${n} 个插件，${e} 项失败`
    },
    result: {
      desktop: '桌面半边',
      python: 'Python 半边',
      copied: '已新建并复制',
      overwritten: '已覆盖',
      current: '已是最新',
      missing: '无',
      enableFailed: 'Python 半边启用失败',
      gatewayNotReloaded: 'Python 半边已更新；运行中的网关未确认重载，重启网关后生效。',
      desktopDisabled: '桌面半边曾被手动关闭，请在 Capabilities ▸ Plugins 重新打开',
      inPlace: '已在目标位置，跳过复制',
      ignored: '忽略（无 plugin.yaml）'
    },
    error: {
      noDir: '请先填写或选择目录',
      noProfile: '请至少勾选一个 Profile',
      noPicker: '当前桌面端没有目录选择器，请直接输入目录路径',
      pickFailed: '选择目录失败',
      failed: '导入失败'
    }
  },
  en: {
    settings: {
      intro:
        'Import every plugin in a local directory: each subdirectory with a plugin.yaml is copied half by half (desktop half → the shared desktop-plugins root, Python half → the checked profiles plugins directories and enabled), overwriting same-named plugins.',
      dirLabel: 'Plugin directory',
      dirPlaceholder: 'e.g. D:\\GitTools\\HermesPlugins',
      dirHint: 'Each plugin is its own subdirectory with a plugin.yaml. The app loads a new desktop half automatically; the gateway rediscovers the Python half.',
      profilesLabel: 'Install Python half into profiles',
      profilesHint: 'The Python half goes only into the checked profiles; the desktop half always goes to the shared desktop-plugins root.',
      profilesLoading: 'Loading profiles…',
      profilesEmpty: 'No profiles available',
      profilesFailed: 'Failed to load the profile list',
      profilesFallback: 'import falls back to the current profile',
      profileCurrent: 'current'
    },
    button: { browse: 'Choose folder…', picking: 'Choosing…', import: 'Import all plugins' },
    picker: { title: 'Choose plugin directory' },
    status: {
      importing: 'Importing…',
      done: n => `Processed ${n} plugin(s)`,
      doneWithErrors: (n, e) => `Processed ${n} plugin(s), ${e} failed`
    },
    result: {
      desktop: 'Desktop half',
      python: 'Python half',
      copied: 'created and copied',
      overwritten: 'overwritten',
      current: 'already current',
      missing: 'none',
      enableFailed: 'Failed to enable Python half',
      gatewayNotReloaded: 'Python half updated; the running gateway did not confirm a reload — restart the gateway to apply.',
      desktopDisabled: 'desktop half was switched off manually — turn it back on in Capabilities ▸ Plugins',
      inPlace: 'already in place, copy skipped',
      ignored: 'Ignored (no plugin.yaml)'
    },
    error: {
      noDir: 'Enter or choose a directory first',
      noProfile: 'Check at least one profile',
      noPicker: 'This desktop build has no directory picker — type the directory path instead',
      pickFailed: 'Directory picker failed',
      failed: 'Import failed'
    }
  }
}

let storage = null
let osDoor = null
let restDoor = null

function halfState(t, info) {
  if (!info) {
    return t('result.missing')
  }

  if (info.copied) {
    return info.existed ? t('result.overwritten') : t('result.copied')
  }

  return t('result.current')
}

function pythonRows(t, info) {
  const rows = Array.isArray(info.profiles) && info.profiles.length > 0 ? info.profiles : null

  if (!rows) {
    return [
      jsx(
        'div',
        { className: 'text-xs', children: `${t('result.python')}: ${halfState(t, info)} — ${info.target}` },
        'python'
      )
    ]
  }

  return rows.map(row =>
    jsx(
      'div',
      {
        className: 'text-xs',
        children: `${t('result.python')} · ${row.name}: ${row.inPlace ? t('result.inPlace') : halfState(t, row)} — ${row.target}`
      },
      `python-${row.name}`
    )
  )
}

function readDecisions() {
  try {
    if (host.pluginDecisions && typeof host.pluginDecisions.get === 'function') {
      return host.pluginDecisions.get() || {}
    }
  } catch {
    // Read-only hint only; absence of decisions is the ordinary case.
  }

  return {}
}

function ResultView({ result }) {
  const t = usePluginI18n(ID)
  const items = Array.isArray(result.items) ? result.items : []
  const errors = Array.isArray(result.errors) ? result.errors : []
  const ignored = Array.isArray(result.ignored) ? result.ignored : []
  const enable = result.enable && typeof result.enable === 'object' ? result.enable : null
  const failed = enable && Array.isArray(enable.failed) ? enable.failed : []
  const decisions = readDecisions()
  const imported = items.filter(item => item.desktop || item.python)
  const rows = items.map(item => {
    const notes = Array.isArray(item.notes) ? [...item.notes] : []

    if (item.desktop && decisions[item.name] === false) {
      notes.push(t('result.desktopDisabled'))
    }

    return jsxs(
      'div',
      {
        className: 'flex flex-col gap-1',
        children: [
          jsx('div', { className: 'text-xs font-medium', style: MONO, children: item.name }),
          item.desktop
            ? jsx('div', {
                className: 'text-xs',
                children: `${t('result.desktop')}: ${halfState(t, item.desktop)} — ${item.desktop.target}`
              })
            : null,
          ...(item.python ? pythonRows(t, item.python) : []),
          notes.length > 0 ? jsx('div', { className: 'text-xs', style: MUTED, children: notes.join('；') }) : null
        ]
      },
      item.name
    )
  })

  return jsxs('div', {
    className: 'flex flex-col gap-2 pt-1',
    children: [
      jsx('div', {
        className: 'text-xs',
        style: MUTED,
        children: `${result.directory} — ${t('status.done', imported.length)}`
      }),
      ...rows,
      failed.length > 0
        ? jsx('div', {
            className: 'text-xs',
            style: ERROR_STYLE,
            children: `${t('result.enableFailed')}: ${failed.map(f => `${f.name} (${f.error})`).join('; ')}`
          })
        : null,
      enable && enable.reload_needed !== false && Array.isArray(enable.enabled) && enable.enabled.length > 0 && !enable.gateway_reloaded
        ? jsx('div', {
            className: 'text-xs',
            style: MUTED,
            children:
              Array.isArray(enable.pendingReload) && enable.pendingReload.length > 0
                ? `${t('result.gatewayNotReloaded')} (${enable.pendingReload.join(', ')})`
                : t('result.gatewayNotReloaded')
          })
        : null,
      errors.length > 0
        ? jsx('div', {
            className: 'text-xs',
            style: ERROR_STYLE,
            children: errors.map(e => `${e.dir}: ${e.error}`).join('；')
          })
        : null,
      ignored.length > 0
        ? jsx('div', { className: 'text-xs', style: MUTED, children: `${t('result.ignored')}: ${ignored.join(', ')}` })
        : null
    ]
  })
}

function SettingsPage() {
  const t = usePluginI18n(ID)
  const [dir, setDir] = useState(() => (storage ? String(storage.get(PREF_KEY, '') || '') : ''))
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [profiles, setProfiles] = useState([])
  const [profilesLoaded, setProfilesLoaded] = useState(false)
  const [profilesError, setProfilesError] = useState('')
  const [picked, setPicked] = useState([])
  // A settings page unmounts when the user navigates away — a late answer must not
  // set state or notify from a dead instance. Setup re-arms the flag for StrictMode.
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true

    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    const load = async () => {
      if (!restDoor) {
        return
      }

      try {
        const res = await restDoor('/profiles', { method: 'GET', timeoutMs: 30000 })

        if (cancelled || !alive.current) {
          return
        }

        if (!res || res.ok !== true) {
          throw new Error((res && res.error) || 'request failed')
        }

        const list = Array.isArray(res.data && res.data.profiles) ? res.data.profiles : []

        setProfiles(list)
        setPicked(list.map(p => p && p.name).filter(Boolean))
      } catch (e) {
        if (!cancelled && alive.current) {
          setProfilesError(e && e.message ? e.message : String(e))
        }
      } finally {
        if (!cancelled && alive.current) {
          setProfilesLoaded(true)
        }
      }
    }

    load()

    return () => {
      cancelled = true
    }
  }, [])

  // 列表还没回来时不当作「后端不支持」：等它落地再决定带不带 profiles。
  const profilesPending = !profilesLoaded && !profilesError

  const toggleProfile = name => {
    setPicked(prev => (prev.includes(name) ? prev.filter(n => n !== name) : [...prev, name]))
  }

  const pick = async () => {
    if (busy || picking) {
      return
    }

    if (!osDoor || typeof osDoor.pickOpenPath !== 'function') {
      setError(t('error.noPicker'))

      return
    }

    setPicking(true)
    setError('')

    try {
      const options = { title: t('picker.title'), directories: true }

      if (dir.trim()) {
        options.defaultPath = dir.trim()
      }

      // ctx.os.pickOpenPath spreads its options into Electron's selectPaths; `directories`
      // (not in the public type) is what makes the dialog pick a folder.
      const chosenPath = await osDoor.pickOpenPath(options)

      if (!alive.current) {
        return
      }

      if (chosenPath) {
        setDir(chosenPath)

        if (storage) {
          storage.set(PREF_KEY, chosenPath)
        }
      }
    } catch (e) {
      if (alive.current) {
        setError(`${t('error.pickFailed')}: ${e && e.message ? e.message : e}`)
      }
    } finally {
      if (alive.current) {
        setPicking(false)
      }
    }
  }

  const run = async () => {
    const directory = dir.trim()

    if (!directory) {
      setError(t('error.noDir'))

      return
    }

    if (busy || profilesPending) {
      return
    }

    if (profilesLoaded && !profilesError && picked.length === 0) {
      setError(t('error.noProfile'))

      return
    }

    setBusy(true)
    setError('')
    setResult(null)

    try {
      if (!restDoor) {
        throw new Error('backend not ready')
      }

      // 列表没读到（老后端 / 网关未重启）时不带 profiles，退回旧行为装到当前 profile。
      const requestBody = picked.length > 0 ? { directory, profiles: picked } : { directory }
      const res = await restDoor('/import', {
        method: 'POST',
        body: requestBody,
        timeoutMs: 180000
      })

      if (!alive.current) {
        return
      }

      if (!res || res.ok !== true) {
        throw new Error((res && res.error) || 'request failed')
      }

      const data = res.data || {}
      const count = Array.isArray(data.items)
        ? data.items.filter(item => item.desktop || item.python).length
        : 0

      setResult(data)

      if (storage) {
        storage.set(PREF_KEY, directory)
      }

      const errCount = Array.isArray(data.errors) ? data.errors.length : 0
      const enableFailed = data.enable && Array.isArray(data.enable.failed) ? data.enable.failed.length : 0

      host.notify({
        kind: errCount || enableFailed ? 'warning' : 'success',
        message: errCount || enableFailed ? t('status.doneWithErrors', count, errCount + enableFailed) : t('status.done', count)
      })
    } catch (e) {
      if (alive.current) {
        setError(`${t('error.failed')}: ${e && e.message ? e.message : e}`)
      }
    } finally {
      if (alive.current) {
        setBusy(false)
      }
    }
  }

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      jsxs('label', {
        className: 'flex flex-col gap-1',
        children: [
          jsx('span', { className: 'text-xs font-medium', children: t('settings.dirLabel') }),
          jsxs('div', {
            className: 'flex gap-2',
            children: [
              jsx(Input, {
                value: dir,
                placeholder: t('settings.dirPlaceholder'),
                disabled: busy,
                onChange: event => setDir(event.target.value)
              }),
              jsx(Button, {
                size: 'sm',
                variant: 'secondary',
                disabled: busy || picking,
                onClick: pick,
                children: picking ? t('button.picking') : t('button.browse')
              })
            ]
          }),
          jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.dirHint') })
        ]
      }),
      jsx('div', {
        className: 'flex flex-col gap-1',
        children: [
          jsx('span', { className: 'text-xs font-medium', children: t('settings.profilesLabel') }),
          profiles.length > 0
            ? jsx('div', {
                className: 'flex flex-wrap gap-2',
                children: profiles.map(p =>
                  jsxs(
                    'div',
                    {
                      className: 'flex items-center gap-1',
                      children: [
                        jsx(Checkbox, {
                          'aria-label': p.name,
                          checked: picked.includes(p.name),
                          disabled: busy,
                          onCheckedChange: () => toggleProfile(p.name)
                        }),
                        jsx('span', {
                          className: 'text-xs',
                          style: { ...MONO, cursor: busy ? 'default' : 'pointer' },
                          onClick: () => {
                            if (!busy) {
                              toggleProfile(p.name)
                            }
                          },
                          children: p.name
                        }),
                        p.active
                          ? jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.profileCurrent') })
                          : null
                      ]
                    },
                    p.name
                  )
                )
              })
            : jsx('span', {
                className: 'text-xs',
                style: MUTED,
                children: profilesError
                  ? `${t('settings.profilesFailed')}: ${profilesError} — ${t('settings.profilesFallback')}`
                  : profilesLoaded
                    ? t('settings.profilesEmpty')
                    : t('settings.profilesLoading')
              }),
          jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.profilesHint') })
        ]
      }),
      jsx('div', {
        className: 'flex gap-2 pt-1',
        children: jsx(Button, {
          size: 'sm',
          disabled: busy || !dir.trim() || profilesPending,
          onClick: run,
          children: busy ? t('status.importing') : t('button.import')
        })
      }),
      error ? jsx('div', { className: 'text-xs', style: ERROR_STYLE, children: error }) : null,
      result ? jsx(ResultView, { result }) : null
    ]
  })
}

export default {
  id: ID,
  name: 'Plugin importer',
  description: 'Batch-imports local plugins from a folder: desktop half to the shared root, Python half only to the checked profiles where it is enabled — Settings ▸ Plugins ▸ Plugin importer.',
  register(ctx) {
    storage = ctx.storage
    osDoor = ctx.os || null
    restDoor = (path, options) => ctx.rest(path, options)

    if (ctx.i18n && typeof ctx.i18n.register === 'function') {
      ctx.i18n.register(MESSAGES)
    }

    if (typeof ctx.registerSettingsPage === 'function') {
      ctx.registerSettingsPage({
        id: 'prefs',
        // A product name in both bundles, so the rail label stays literal.
        title: 'Plugin importer',
        icon: 'cloud-download',
        order: 73,
        render: () => jsx(SettingsPage, {})
      })
    }
  }
}
