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

import { useEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { Button, Checkbox, host, Input, usePluginI18n } from '@hermes/plugin-sdk'

const ID = 'plugin-importer'
const PREF_KEY = 'lastDir'

const MUTED = { color: 'var(--ui-text-tertiary)' }
const ERROR_STYLE = { color: 'var(--ui-text-error, var(--ui-text-tertiary))' }
const MONO = { fontFamily: 'var(--font-mono, ui-monospace)' }

// Keep the actions steady when their labels change. Only the small status
// indicator moves during a long import, even with hundreds of result rows.
const SETTINGS_CSS = `
.plugin-importer-browse { min-inline-size: 7.5em; }
.plugin-importer-run { min-inline-size: 9em; }
.plugin-importer-option {
  border-radius: 5px;
  padding: 2px 6px;
}
.plugin-importer-option[data-selected="true"] {
  background-color: var(--ui-row-active-background);
}
@media (prefers-reduced-motion: no-preference) {
  .plugin-importer-option { transition: background-color 120ms ease-out; }
  .plugin-importer-feedback { animation: plugin-importer-in 150ms ease-out; }
  .plugin-importer-run[aria-busy="true"]::before {
    content: "";
    width: .85em;
    height: .85em;
    border: 1.5px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: plugin-importer-spin 800ms linear infinite;
  }
  @keyframes plugin-importer-spin { to { transform: rotate(1turn); } }
  @keyframes plugin-importer-in { from { opacity: 0; transform: translateY(2px); } }
}`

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
      profilesFallback: '兼容模式会安装到当前 Profile，并同步更新默认目录中已有的同名包',
      profileCurrent: '当前'
    },
    button: { browse: '选择目录…', picking: '选择中…', import: '导入全部插件', all: '全选', current: '仅当前', retry: '重新读取 Profile' },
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
      copyFailed: '复制失败',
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
      profilesFallback: 'Compatibility mode installs to the current profile and updates any existing copy in the default profile',
      profileCurrent: 'current'
    },
    button: { browse: 'Choose folder…', picking: 'Choosing…', import: 'Import all plugins', all: 'Select all', current: 'Current only', retry: 'Reload profiles' },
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
      copyFailed: 'copy failed',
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

function lastDirectory() {
  try {
    return String(storage?.get(PREF_KEY, '') || '')
  } catch {
    return ''
  }
}

function rememberDirectory(directory) {
  try {
    storage?.set(PREF_KEY, directory)
  } catch {
    // A preference write must not turn a completed import into a failure.
  }
}

function halfState(t, info) {
  if (!info) {
    return t('result.missing')
  }

  if (info.error) {
    return t('result.copyFailed')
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
        style: row.error ? ERROR_STYLE : undefined,
        children: `${t('result.python')} · ${row.name}: ${row.inPlace ? t('result.inPlace') : halfState(t, row)} — ${row.target}`
      },
      `python-${row.name}`
    )
  )
}

function importSummary(result) {
  let count = 0
  let failures = (result.errors?.length || 0) + (result.enable?.failed?.length || 0)

  for (const item of result.items || []) {
    const profiles = item.python?.profiles || []
    let failedProfiles = 0
    for (const profile of profiles) {
      if (profile.error) failedProfiles++
    }

    if (item.desktop || (item.python && (!profiles.length || failedProfiles < profiles.length))) {
      count++
    }
    failures += failedProfiles + (item.desktopError ? 1 : 0)
  }

  return { count, failures }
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

function ResultView({ result, summary }) {
  const t = usePluginI18n(ID)
  const items = Array.isArray(result.items) ? result.items : []
  const errors = Array.isArray(result.errors) ? result.errors : []
  const ignored = Array.isArray(result.ignored) ? result.ignored : []
  const enable = result.enable && typeof result.enable === 'object' ? result.enable : null
  const failed = enable && Array.isArray(enable.failed) ? enable.failed : []
  const needsReload = enable && (enable.reload_needed ?? (Array.isArray(enable.enabled) && enable.enabled.length > 0))
  const decisions = readDecisions()
  const { count, failures } = summary
  const rows = items.map(item => {
    const notes = Array.isArray(item.notes) ? [...item.notes] : []

    if (item.desktop && decisions[item.name] === false) {
      notes.push(t('result.desktopDisabled'))
    }

    const lines = [jsx('div', { className: 'text-xs font-medium', style: MONO, children: item.name })]
    if (item.desktop) {
      lines.push(jsx('div', {
        className: 'text-xs',
        children: `${t('result.desktop')}: ${halfState(t, item.desktop)} — ${item.desktop.target}`
      }))
    }
    if (item.python) lines.push(...pythonRows(t, item.python))
    if (notes.length) {
      lines.push(jsx('div', {
        className: 'text-xs',
        style: item.desktopError || item.python?.profiles?.some(row => row.error) ? ERROR_STYLE : MUTED,
        children: notes.join('；')
      }))
    }

    // Chromium can skip layout and paint for offscreen plugins. Estimate the
    // height from the number of lines until the first real measurement.
    return jsxs('div', {
      className: 'flex flex-col gap-1',
      style: { contentVisibility: 'auto', containIntrinsicBlockSize: `auto ${lines.length * 1.25}rem` },
      children: lines
    }, item.dir || item.name)
  })

  return jsxs('div', {
    className: 'flex flex-col gap-2 pt-1',
    style: { overflowWrap: 'anywhere' },
    children: [
      jsx('div', {
        role: 'status',
        className: 'plugin-importer-feedback text-xs',
        style: failures ? ERROR_STYLE : MUTED,
        children: `${result.directory} — ${failures ? t('status.doneWithErrors', count, failures) : t('status.done', count)}`
      }),
      ...rows,
      failed.length > 0
        ? jsx('div', {
            className: 'text-xs',
            style: ERROR_STYLE,
            children: `${t('result.enableFailed')}: ${failed.map(f => `${f.profile ? f.profile + ' · ' : ''}${f.name} (${f.error})`).join('; ')}`
          })
        : null,
      needsReload && !enable.gateway_reloaded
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

async function notifyImport(t, { count, failures }) {
  try {
    await host.notify?.({
      kind: failures ? 'warning' : 'success',
      message: failures ? t('status.doneWithErrors', count, failures) : t('status.done', count)
    })
  } catch {
    // Notification delivery is independent of the completed import.
  }
}

function SettingsPage() {
  const t = usePluginI18n(ID)
  const [dir, setDir] = useState(lastDirectory)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [report, setReport] = useState(null)
  const [error, setError] = useState('')
  const [profiles, setProfiles] = useState([])
  const [profilesLoaded, setProfilesLoaded] = useState(false)
  const [profilesError, setProfilesError] = useState('')
  const [profileAttempt, setProfileAttempt] = useState(0)
  const [picked, setPicked] = useState([])
  // Clicks can arrive before React publishes the disabled buttons.
  const actionPending = useRef(false)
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
      try {
        if (!restDoor) {
          throw new Error('backend not ready')
        }

        const res = await restDoor('/profiles', { method: 'GET', timeoutMs: 30000 })

        if (cancelled || !alive.current) {
          return
        }

        if (!res || res.ok !== true) {
          throw new Error((res && res.error) || 'request failed')
        }

        const list = Array.isArray(res.data?.profiles)
          ? res.data.profiles.filter(p => typeof p?.name === 'string' && p.name.trim())
          : []

        setProfiles(list)
        setPicked(list.map(p => p.name))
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
  }, [profileAttempt])

  // 列表还没回来时不当作「后端不支持」：等它落地再决定带不带 profiles。
  const profilesPending = !profilesLoaded && !profilesError
  const activeProfile = useMemo(() => profiles.find(profile => profile.active), [profiles])
  const needsProfile = profilesLoaded && !profilesError && picked.length === 0

  const retryProfiles = () => {
    if (actionPending.current || profilesPending) {
      return
    }

    setProfilesLoaded(false)
    setProfilesError('')
    setError('')
    setProfileAttempt(value => value + 1)
  }

  // Directory edits should not rebuild the profile grid or the previous report.
  const reportView = useMemo(() => report && jsx(ResultView, report), [report])
  const currentLabel = t('settings.profileCurrent')
  const profileGrid = useMemo(() => {
    const toggleProfile = name => {
      setPicked(prev => (prev.includes(name) ? prev.filter(n => n !== name) : [...prev, name]))
    }
    const selected = new Set(picked)
    return jsx('div', {
      className: 'flex flex-wrap gap-2',
      children: profiles.map(p => {
        const checked = selected.has(p.name)
        const toggle = () => { if (!busy) toggleProfile(p.name) }
        return jsxs('div', {
          className: 'plugin-importer-option flex items-center gap-1',
          'data-selected': checked,
          children: [
            jsx(Checkbox, {
              'aria-label': p.name,
              checked,
              disabled: busy,
              onCheckedChange: toggle
            }),
            jsx('span', {
              className: 'text-xs',
              style: { ...MONO, cursor: busy ? 'default' : 'pointer' },
              onClick: toggle,
              children: p.name
            }),
            p.active ? jsx('span', { className: 'text-xs', style: MUTED, children: currentLabel }) : null
          ]
        }, p.name)
      })
    })
  }, [profiles, picked, busy, currentLabel])

  const pick = async () => {
    if (busy || picking || actionPending.current) {
      return
    }

    if (!osDoor || typeof osDoor.pickOpenPath !== 'function') {
      setError(t('error.noPicker'))

      return
    }

    actionPending.current = true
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
        rememberDirectory(chosenPath)
      }
    } catch (e) {
      if (alive.current) {
        setError(`${t('error.pickFailed')}: ${e && e.message ? e.message : e}`)
      }
    } finally {
      actionPending.current = false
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

    if (busy || picking || profilesPending || actionPending.current) {
      return
    }

    if (needsProfile) {
      return
    }

    actionPending.current = true
    setBusy(true)
    setError('')
    setReport(null)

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
      const summary = importSummary(data)
      setReport({ result: data, summary })
      rememberDirectory(directory)
      void notifyImport(t, summary)
    } catch (e) {
      if (alive.current) {
        setError(`${t('error.failed')}: ${e && e.message ? e.message : e}`)
      }
    } finally {
      actionPending.current = false
      if (alive.current) {
        setBusy(false)
      }
    }
  }

  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('style', { children: SETTINGS_CSS }),
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      jsxs('label', {
        className: 'flex flex-col gap-1',
        children: [
          jsx('span', { className: 'text-xs font-medium', children: t('settings.dirLabel') }),
          jsxs('div', {
            className: 'flex gap-2',
            children: [
              jsx(Input, {
                className: 'min-w-0 flex-1',
                'aria-label': t('settings.dirLabel'),
                value: dir,
                placeholder: t('settings.dirPlaceholder'),
                disabled: busy || picking,
                onChange: event => setDir(event.target.value)
              }),
              jsx(Button, {
                className: 'plugin-importer-browse shrink-0',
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
          jsxs('div', {
            className: 'flex flex-wrap items-center gap-2',
            children: [
              jsx('span', { className: 'text-xs font-medium', children: t('settings.profilesLabel') }),
              profilesLoaded && profiles.length === 0 ? jsx(Button, {
                size: 'sm',
                variant: 'secondary',
                disabled: busy || picking,
                onClick: retryProfiles,
                children: t('button.retry')
              }) : null,
              profiles.length > 1 ? jsx(Button, {
                size: 'sm',
                variant: 'secondary',
                disabled: busy || picked.length === profiles.length,
                onClick: () => setPicked(profiles.map(profile => profile.name)),
                children: t('button.all')
              }) : null,
              profiles.length > 1 && activeProfile ? jsx(Button, {
                size: 'sm',
                variant: 'secondary',
                disabled: busy || (picked.length === 1 && picked[0] === activeProfile.name),
                onClick: () => setPicked([activeProfile.name]),
                children: t('button.current')
              }) : null
            ]
          }),
          profiles.length > 0
            ? profileGrid
            : jsx('span', {
                role: 'status',
                className: 'plugin-importer-feedback text-xs',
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
        'aria-live': 'polite',
        children: jsx(Button, {
          size: 'sm',
          className: 'plugin-importer-run',
          'aria-busy': busy,
          disabled: busy || picking || !dir.trim() || profilesPending || needsProfile,
          onClick: run,
          children: busy ? t('status.importing') : t('button.import')
        })
      }),
      error || (needsProfile && profiles.length > 0)
        ? jsx('div', { role: 'alert', className: 'plugin-importer-feedback text-xs', style: ERROR_STYLE, children: error || t('error.noProfile') })
        : null,
      reportView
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
