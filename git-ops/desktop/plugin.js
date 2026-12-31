// git-ops desktop half — repo discovery, status, generated commit message, commit / push / pull / discard.
// Plain ESM, no JSX: UI is built with jsx()/jsxs() from react/jsx-runtime.

import {
  atom, host, useValue, usePluginI18n, Button, Textarea, Input, Codicon, Switch,
  Dialog, DialogContent, DialogHeader, DialogTitle, writeClipboardText,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

let rest = null
// The plugin context, kept for its SCOPED lifecycle doors (setTimeout / storage). A bare
// setTimeout survives a plugin reload and stacks a second poller on the first — the host
// can only cancel timers it handed out itself.
let ctxRef = null
let store = null

const ID = 'git-ops'
// The pane's contribution id is namespaced by ctx.register (`<pluginId>:<paneId>`), which
// is also the id the app's pane tree stores — what `host.revealPane` takes.
const GIT_PANE_ID = `${ID}:pane`
// Live on-screen visibility of THAT pane: the status-bar chip reads it so an "already
// open" click changes nothing silently, and the branch label only ever quotes a repo the
// pane is drawing right now.
const PANE_VISIBLE = typeof host.paneVisibility === 'function' ? host.paneVisibility(GIT_PANE_ID) : atom(false)
// Branch + dirty count the pane has just drawn; written by GitPane on each successful
// status read, cleared with the repo. The chip never probes on its own: a second poller
// behind a closed pane spawns git for numbers nobody opened, and quoting a remembered
// branch would be a stale number.
const $paneStatus = atom(null)
// The backend emits one of these after every mutating tool call (commit / push / pull /
// discard / operation), so the pane refreshes on the change instead of waiting out its poll
// backoff.
const GIT_EVENTS = ['commit', 'push', 'pull', 'discard', 'operation', 'branch']
// Mirrors gitops.BLOCKING_OPERATIONS: these own the repo until finished, so the pane has to
// disable its mutations exactly where the backend refuses them. A bisect is reported by the
// backend but never stops ordinary work, so it must not disable anything here. `am` (a
// conflicted `git am` patch series) blocks like a rebase: only `git am --continue/--abort`
// clears it.
const BLOCKING_OPERATIONS = ['rebase', 'merge', 'cherry-pick', 'revert', 'am']
// Last change this session was told about; the pane reads it with useValue and refreshes
// when the count moves. `repo` is the resolved work-tree root the backend acted on.
const $gitChange = atom({ seq: 0, kind: '', repo: '' })

// The composer's coding status bar (branch / ahead-behind / ±) belongs to the app core:
// there is no plugin-facing refresh door (the loader's import allowlist is
// @hermes/plugin-sdk + react, and `host` exposes no repo slot), and a pane-driven mutation
// is a REST call — no tool.complete, so the core's workspace-change edge never fires. The
// one edge the core does leave open is its `window` focus listener
// (apps/desktop/src/store/coding-status.ts), so a finished mutation pokes that edge instead
// of leaving the bar stale until the next turn settles. Its listeners are bounded read-only
// refreshes (fleet roster, metrics, background sync, sidebar), so this fires once per
// mutation — never once per repo row.
// One poke per second: a REST mutation now bumps the pane's own atom AND arrives back as a
// broadcast event, and the bar only ever shows the end state — the second probe is waste.
let lastPoke = 0
let pokingCodingBar = false
const pokeCodingBar = () => {
  const now = Date.now()
  if (now - lastPoke < 1000) return
  lastPoke = now
  try {
    pokingCodingBar = true
    window.dispatchEvent(new FocusEvent('focus'))
  } catch (err) {
    console.warn('[git-ops] coding-bar refresh', err && err.message)
  } finally {
    pokingCodingBar = false
  }
}

const normPath = (p) => {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
  // Drive-letter and UNC paths are case-insensitive; POSIX paths are not.
  return /^[a-zA-Z]:\//.test(s) || s.startsWith('//') ? s.toLowerCase() : s
}
// The longest entry of `paths` that equals or is an ancestor of `at` (normPath-compared), '' if none.
const longestPath = (paths, at) => {
  const target = normPath(at)
  let match = ''
  for (const raw of paths) {
    const path = normPath(raw)
    if (path && (target === path || target.startsWith(path + '/')) && path.length > match.length) match = path
  }
  return match
}

// The backend hashes its own porcelain output into `sig`: the whole status in one short
// string. Unchanged means the pane would draw exactly the same rows, so the state update
// (and the re-render a poll of a 500-row file list causes) can be skipped. The fallback
// covers a backend that has not been restarted since this shipped.
const statusSig = (st) => st.sig || JSON.stringify([
  st.head, st.branch, st.upstream, st.ahead, st.behind, st.operation, st.lock, st.files
])

// Two repo rows describe the same repo: the scan-built one and the one a /status folds in.
// A successful read also clears `pending`/`error`: a scan with probe=0 fills rows in after.
const foldRow = (row, st) => ({ ...row, pending: false, error: '', branch: st.branch, upstream: st.upstream,
  ahead: st.ahead, behind: st.behind, dirty: st.dirty ?? (st.files || []).length })
// Stable empty list: `files || []` would hand the memoised FileList a fresh prop every render.
const NO_FILES = []

const GET_TIMEOUT = 150000
// Every mutating POST is budgeted server-side (REST_BUDGET = 300s in gitops.py: the call
// cuts its own git commands to answer before this client gives up). This value is the
// BACKSTOP for a backend that died or never answered — a shorter one aborted a slow push
// while git kept running, so the pane reported a failure for an operation that had landed.
const POST_TIMEOUT = 330000
const SEARCH_DEBOUNCE_MS = 100
// A mutation's own /status lands within milliseconds of the event it fires; anything that
// asks for the same repo inside this window is answering the same question twice.
const SELF_REFRESH_MS = 1500
const ROW = 24
const VIRTUAL_AFTER = 150

// ── preferences (ctx.storage) ────────────────────────────────────────────
// Everything that used to be a literal in this file — the .meta filter, the poll cadence,
// the scan depth — is a user preference now, persisted per profile and edited in
// Settings ▸ Plugins ▸ Git Ops.

const PREF_KEY = 'prefs'
// `editor` is the Settings ▸ Plugins choice for the /open door. 'auto' and 'winc' both
// prefer Winc, 'visualstudio' prefers Visual Studio, and each of them falls back to VS Code
// (absent, or unable to start), so no choice can leave a click with no editor; 'vscode'
// starts at VS Code and skips the other two. The backend validates the same set.
const EDITOR_CHOICES = ['auto', 'winc', 'vscode', 'visualstudio']
// The per-suffix mapping may name only a concrete editor: 'auto' is the global /open choice, and
// an unmapped suffix opens in the OS default app rather than any editor.
const OPEN_EDITOR_CHOICES = EDITOR_CHOICES.filter((id) => id !== 'auto')
// The dropdown's label keys, in EDITOR_CHOICES order — one map, so the menu and the stored
// record can never disagree about which choice is listed or in effect.
const EDITOR_LABELS = { auto: 'settings.editorAuto', winc: 'settings.editorWinc', vscode: 'settings.editorVscode', visualstudio: 'settings.editorVisualstudio' }
// 点击变更行首先尝试的打开方式（Settings ▸ Plugins ▸ Git Ops）；其余方式按
// TortoiseGit → 编辑器 → 面板内 diff 的固定顺序回退。
const ROW_CLICK_CHOICES = ['tgit', 'diff', 'editor']
const ROW_CLICK_LABELS = { tgit: 'settings.rowClickTgit', diff: 'settings.rowClickDiff', editor: 'settings.rowClickEditor' }
const PREF_DEFAULTS = { ignoreSuffixes: '.meta', editor: 'auto', changeClick: 'tgit', browserOpen: true, browserSuffixes: '.html, .htm', openWith: [], pollSeconds: 5, scanDepth: 6 }
const POLL_MIN_S = 2
const POLL_MAX_S = 120
const DEPTH_MIN = 1
// Mirrors gitops.MAX_SCAN_DEPTH, which clamps every scan server-side: a larger box here
// only let a user pick a number the core silently ignored. A test asserts the two agree.
const DEPTH_MAX = 8

const clampInt = (value, min, max, fallback) => {
  // '' / null are NOT 0: Number('') === 0 silently clamped a cleared box to the MINIMUM
  // (poll 2s, depth 1) instead of falling back to the default. Only a real number (or a
  // numeric string) is clamped; a blank or non-numeric entry reads as absent.
  if (value === null || value === undefined || typeof value === 'boolean') return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Stored prefs, coerced — a hand-edited or partially-written record must not poison the pane. */
function readPrefs() {
  let raw = {}
  try {
    raw = (store && store.get(PREF_KEY, {})) || {}
  } catch (err) {
    console.warn('[git-ops] prefs', err && err.message)
  }
  return {
    ignoreSuffixes: typeof raw.ignoreSuffixes === 'string'
      ? raw.ignoreSuffixes
      : PREF_DEFAULTS.ignoreSuffixes,
    editor: EDITOR_CHOICES.includes(raw.editor) ? raw.editor : PREF_DEFAULTS.editor,
    changeClick: ROW_CLICK_CHOICES.includes(raw.changeClick) ? raw.changeClick : PREF_DEFAULTS.changeClick,
    browserOpen: typeof raw.browserOpen === 'boolean' ? raw.browserOpen : PREF_DEFAULTS.browserOpen,
    browserSuffixes: typeof raw.browserSuffixes === 'string'
      ? raw.browserSuffixes
      : PREF_DEFAULTS.browserSuffixes,
    openWith: normalizeOpenWithRules(raw.openWith),
    pollSeconds: clampInt(raw.pollSeconds, POLL_MIN_S, POLL_MAX_S, PREF_DEFAULTS.pollSeconds),
    scanDepth: clampInt(raw.scanDepth, DEPTH_MIN, DEPTH_MAX, PREF_DEFAULTS.scanDepth)
  }
}

const $prefs = atom(PREF_DEFAULTS)

function savePrefs(next) {
  // Merge over what is stored: the settings page always hands the whole draft, but a caller
  // saving ONE field must not reset the others — a partial save used to blank the suffix list
  // and re-arm the browser toggle the user had switched off.
  const merged = {
    ...PREF_DEFAULTS,
    ...readPrefs(),
    ...(next || {})
  }
  const clean = {
    ignoreSuffixes: String(merged.ignoreSuffixes || ''),
    editor: EDITOR_CHOICES.includes(merged.editor) ? merged.editor : PREF_DEFAULTS.editor,
    changeClick: ROW_CLICK_CHOICES.includes(merged.changeClick) ? merged.changeClick : PREF_DEFAULTS.changeClick,
    browserOpen: typeof merged.browserOpen === 'boolean' ? merged.browserOpen : PREF_DEFAULTS.browserOpen,
    browserSuffixes: String(merged.browserSuffixes || ''),
    openWith: normalizeOpenWithRules(merged.openWith),
    pollSeconds: clampInt(merged.pollSeconds, POLL_MIN_S, POLL_MAX_S, PREF_DEFAULTS.pollSeconds),
    scanDepth: clampInt(merged.scanDepth, DEPTH_MIN, DEPTH_MAX, PREF_DEFAULTS.scanDepth)
  }
  try {
    if (store) store.set(PREF_KEY, clean)
  } catch (err) {
    console.warn('[git-ops] prefs save', err && err.message)
  }
  $prefs.set(clean)
  return clean
}

/** '.meta, *.asset' → ['.meta', '.asset'] — the suffix test is a plain endsWith. */
function parseSuffixes(text) {
  return String(text || '')
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase().replace(/^\*/, ''))
    .filter(Boolean)
    .map((s) => (s.startsWith('.') ? s : '.' + s))
}

/** One stored rule: a lowercased suffix (a leading '*' optional, a leading '.' required, plain
 *  dotted name only) plus one of the concrete editors /open knows. Null for junk, which is
 *  dropped rather than ever reaching the backend. */
function openWithRule(suffix, editor) {
  const raw = String(suffix || '').trim().toLowerCase().replace(/^\*/, '')
  const ed = String(editor || '').trim().toLowerCase()
  const dot = raw.startsWith('.') ? raw : '.' + raw
  if (!raw || !OPEN_EDITOR_CHOICES.includes(ed) || !/^\.[a-z0-9._+-]+$/.test(dot)) return null
  return { suffix: dot, editor: ed }
}

/** The stored record → a clean rule list for the row's right-hand open button. Accepts the
 *  legacy string form ('.cs=vscode, .md=visualstudio') so a record saved before the list
 *  editor migrates on read; a repeated suffix keeps its first occurrence and any junk entry or
 *  non-list value yields an empty list. */
function normalizeOpenWithRules(value) {
  const rules = []
  const seen = new Set()
  const push = (rule) => {
    if (!rule || seen.has(rule.suffix)) return
    seen.add(rule.suffix)
    rules.push(rule)
  }
  if (typeof value === 'string') {
    for (const entry of value.split(/[,;\n]+/)) {
      const at = entry.indexOf('=')
      if (at > 0) push(openWithRule(entry.slice(0, at), entry.slice(at + 1)))
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry && typeof entry === 'object') push(openWithRule(entry.suffix, entry.editor))
    }
  }
  return rules
}

/** The editor the setting names for this path, or null for the OS default app — the longest
 *  configured suffix wins, and an omitted list fails closed (no rule, no editor). */
function openEditorFor(path, rules) {
  if (!Array.isArray(rules)) return null
  const lower = String(path || '').toLowerCase()
  let best = null
  for (const rule of rules) {
    if (rule && lower.endsWith(rule.suffix) && (!best || rule.suffix.length > best.suffix.length)) best = rule
  }
  return best ? best.editor : null
}

// ── files a browser should show ──────────────────────────────────────────
// A rendered page is not something to read in an editor, so rows for these suffixes hand the
// file to the OS default handler instead of the `/open` chain. The path handed over must be a
// BARE absolute path: this app routes a `file:` URL to reveal-in-file-manager on purpose
// (apps/desktop/electron/external-open.ts), so a URL here would open Explorer, not the page.
// The renderer door is `ctx.os.openExternal` — the OS side of the app, i.e. the user's machine,
// while the Python backend may live on the other end of an SSH connection.
// The list is a SETTING (`PREF_DEFAULTS.browserSuffixes` is its only literal), so a user can add
// a suffix without a second copy drifting from the one the pane reads. There is deliberately NO
// default argument: a caller that forgets the list must get "not a page", never the enabled list,
// or forgetting the prefs would silently re-arm a feature the user switched off.
function isBrowserFile(path, suffixes) {
  const lower = String(path || '').toLowerCase()

  return (suffixes || []).some((suffix) => suffix && lower.endsWith(suffix))
}

// porcelain v2 reports the XY pair (index status + work-tree status) per entry, so a deletion
// arrives as "D." or ".D" — never the bare "D". A 'D' in that pair means the ROW READS AS A
// DELETION (also true for a conflict where our side is deleted, e.g. "DU"; a file may still be
// on disk there), so its diff is the answer rather than an OS open: handing a deleted path to
// the shell fails and raises the app's open-failed dialog for a row the user knows is gone.
// Conflicts in general ('UU', 'AU') keep going to the editor/diff chain as before.
const isDeletedCode = (code) => String(code || '').includes('D')

/** The label a tooltip quotes: the editor a click actually tries first. */
const EDITOR_NAMES = { winc: 'Winc', vscode: 'VS Code', visualstudio: 'Visual Studio' }
const editorName = (editor) => EDITOR_NAMES[editor] || EDITOR_NAMES.winc

/** Open one repo-relative path with the OS default handler — a file in whatever app the OS
 *  associates with it, a directory in the file manager. False when this host has no OS door
 *  (the browser-hosted webapp), when the path is not one this pane may hand over, or when the
 *  call threw — every caller keeps its own fallback for exactly those cases.
 *  The path handed over must be a BARE absolute path: this app routes a `file:` URL to
 *  reveal-in-file-manager on purpose (apps/desktop/electron/external-open.ts), so a URL would
 *  open the parent folder instead of the target. */
async function openWithSystem(repo, path) {
  const bridgeOs = ctxRef && ctxRef.os
  const root = String(repo || '').replace(/[\\/]+$/, '')
  const rel = String(path || '')

  if (!bridgeOs || typeof bridgeOs.openExternal !== 'function') return false
  if (!root || !rel) return false
  // The pane does this join itself, so it is the boundary that hands a string to the OS shell.
  // Mirror the backend's own containment (`_inside` in dashboard/plugin_api.py): an absolute
  // path or a '..' segment would leave the work tree, so both are refused instead of "opened".
  if (/^[\\/]/.test(rel) || /^[a-zA-Z]:/.test(rel) || rel.split(/[\\/]/).includes('..')) return false

  const abs = `${root}/${rel}`

  try {
    return await bridgeOs.openExternal(abs)
  } catch (err) {
    console.warn('[git-ops] openWithSystem', err && err.message)

    return false
  }
}

/** Open one directory with the OS file manager. Bare absolute path → the app's local-path
 *  door (shell.openPath on the desktop's own machine); a `file:` URL only reveals the item in
 *  its parent here. False when this host has no OS door, the path is empty or the shell
 *  refused/threw — the caller reports the failure. */
async function openDirectory(path) {
  const bridgeOs = ctxRef && ctxRef.os
  const target = String(path || '').trim()
  if (!bridgeOs || typeof bridgeOs.openExternal !== 'function' || !target) return false
  try {
    return await bridgeOs.openExternal(target)
  } catch (err) {
    console.warn('[git-ops] openDirectory', err && err.message)
    return false
  }
}

// ── scoped timers ────────────────────────────────────────────────────────
// ctx.setTimeout is cancelled on unload/reload/disable; a raw one is not. The fallback
// keeps an older host working.

const scopedTimeout = (fn, ms) => {
  if (ctxRef && typeof ctxRef.setTimeout === 'function') return ctxRef.setTimeout(fn, ms)
  const id = setTimeout(fn, ms)
  return () => clearTimeout(id)
}

// ── agent tool edge ──────────────────────────────────────────────────────
// The agent commits from its shell (terminal / execute_code), not through git-ops' own
// tools, so no plugin.<id>.* frame exists for that work and the pane would wait out its
// poll backoff (up to 12x pollSeconds, a minute). Every tool.complete still reaches the
// window, so a finished tool that can touch a work tree pokes the same change edge. One
// poke per TOOL_POKE_MS with a trailing one for a burst's last call: a shell-heavy turn
// does not spawn a status read per tool call.
const TOOL_POKE_MS = 2000
const REPO_TOOLS = new Set(['terminal', 'execute_code', 'write_file', 'patch', 'tool_call', 'delegate_task'])
let toolPokeAt = 0
let toolPokeTimer = null
const bumpChange = (kind) => {
  const prev = $gitChange.get()
  $gitChange.set({ seq: prev.seq + 1, kind, repo: '' })
}
function pokeRepoChange() {
  const now = Date.now()
  const wait = TOOL_POKE_MS - (now - toolPokeAt)
  if (wait <= 0) {
    toolPokeAt = now
    bumpChange('tool')
    return
  }
  if (toolPokeTimer) return
  toolPokeTimer = scopedTimeout(() => {
    toolPokeTimer = null
    toolPokeAt = Date.now()
    bumpChange('tool')
  }, wait)
}

// ── repo file index cache ────────────────────────────────────────────────
// Listings are shared across callers. A suffix edit changes the cache key.
// A Git event invalidates all suffix variants for the affected work tree.
const FILE_CACHE_TTL_MS = 180000
const FILE_CACHE_MAX = 8
const fileCache = new Map() // repo + suffixes -> { files, sig, at }
// The map entry itself owns the in-flight read. Removing it revokes both the
// promise's cache write and its UI update, without disturbing another repo.
const filePending = new Map()
const cacheKey = (repo, suffixes) => `${normPath(repo)}\u0000${suffixes.join(',')}`

function invalidateFiles(repo) {
  const prefix = normPath(repo) + '\u0000'
  for (const key of filePending.keys()) {
    if (!repo || key.startsWith(prefix)) filePending.delete(key)
  }
  // Force a fresh read, keeping the old paths only for comparison. The
  // bounded cache evicts invalidated entries first.
  for (const [key, entry] of fileCache) {
    if (!repo || key.startsWith(prefix)) entry.at = -Infinity
  }
}

function cacheFiles(key, files, sig) {
  fileCache.set(key, { files, sig, at: Date.now() })
  if (fileCache.size <= FILE_CACHE_MAX) return
  let oldest = ''
  let at = Infinity
  for (const [key, entry] of fileCache) {
    if (entry.at < at) {
      at = entry.at
      oldest = key
    }
  }
  if (oldest) fileCache.delete(oldest)
}

// Share filtering and sorting as well as the REST call. Never publish stale
// answers (including errors) after a checkout or an explicit refresh.
function readFiles(key, target, base, suffixes, sig = '') {
  const pending = filePending.get(key)
  if (pending && pending.sig === sig) return pending.promise
  const request = { sig }
  request.promise = api(`/files?repo=${enc(target)}&cwd=${enc(base || target)}`)
    .then((data) => {
      if (filePending.get(key) !== request) return null
      const files = (data.files || []).filter((path) => {
        if (!suffixes.length) return true
        const lower = path.toLowerCase()
        return !suffixes.some((suffix) => lower.endsWith(suffix))
      }).sort()
      // A branch or content change often leaves every filename intact.
      // Retain the tree's expansion cache and lowercase search index then.
      const prior = fileCache.get(key)?.files
      const paths = prior && prior.length === files.length && files.every((path, i) => path === prior[i])
        ? prior : files
      cacheFiles(key, paths, sig)
      return paths
    }, (err) => {
      if (filePending.get(key) !== request) return null
      throw err
    })
    .finally(() => {
      if (filePending.get(key) === request) filePending.delete(key)
    })
  filePending.set(key, request)
  return request.promise
}

// ── i18n ─────────────────────────────────────────────────────────────────
// Strings live in this plugin's own bundles; the app's active locale picks one. Any new
// user-visible text goes here, never inline in a render.

const MESSAGES = {
  zh: {
    search: {
      toggle: '文件搜索',
      expand: '展开文件搜索',
      collapse: '收起文件搜索',
      term: '文件名关键词',
      suffix: '后缀，如 .py',
      loading: '正在读取文件列表…',
      count: (total, matched) => `共 ${total} 个文件，匹配 ${matched}`,
      clear: '清除',
      clearTip: '清除过滤条件',
      empty: '没有匹配的文件',
      emptyRepo: '(空仓库)'
    },
    git: { noRepo: '未找到仓库', loading: '正在读取仓库状态…', clean: '工作区干净', noGit: '无 Git 仓库', unreadable: '无法读取仓库状态' },
    project: {
      pick: '选择项目',
      follow: '跟随对话',
      empty: '暂无项目',
      title: '切换 Git 项目（切对话后自动跟随该对话的项目）'
    },
    chip: {
      label: 'Git',
      open: '打开 Git 面板',
      offscreen: '请更新桌面端后从状态栏打开面板'
    },
    remote: {
      menu: '切换本分支远端（推送与拉取都改）',
      none: '无远端',
      loading: '读取远端…',
      empty: '未配置远端',
      push: '推送',
      pull: '拉取上游',
      mismatch: '推送和拉取不是同一个远端',
      switched: (name) => `本分支远端已切到 ${name}`,
      switchFailed: (why) => `切远端失败：${why}`,
      branchOnly: '切换远程分支（只切分支，不改远端）'
    },
    branch: {
      menu: '切换分支',
      none: '未读取分支',
      loading: '读取分支…',
      empty: '没有本地分支',
      detached: '游离 HEAD',
      gone: 'upstream 已删除',
      failed: '读取失败',
      switched: (name) => `已切换到 ${name}`,
      switchFailed: (why) => `切换失败：${why}`,
      remote: {
        menu: '切换远程分支',
        none: '无上游',
        loading: '读取远程分支…',
        empty: '没有远程分支',
        local: '本地已有',
        created: (name, remote) => `已创建本地分支 ${name}（跟踪 ${remote}）`,
        switched: (name) => `已切换到 ${name}`,
        switchFailed: (why) => `切换失败：${why}`
      }
    },
    tip: {
      row: '点击打开 diff（TortoiseGit / 编辑器）',
      openFile: (name) => `点击用编辑器打开（${name}）`,
      openHtml: '点击用默认浏览器打开',
      openFolder: (path) => `在文件管理器中打开 ${path}`,
      openWith: '打开（按后缀设置选软件，未配置用系统默认程序）',
      openDir: '在文件管理器中打开该目录',
      copyPath: '复制工程内路径',
      copyName: '只复制名称和后缀',
      copied: '已复制',
      untracked: '新文件：放弃修改会将其删除'
    },
    message: { placeholder: '提交信息（可留空，提交时自动生成）' },
    button: {
      scan: '扫描中…',
      refresh: '刷新',
      openFolder: '打开目录',
      generate: '生成信息',
      generating: '生成中…',
      commit: '仅提交',
      committing: '提交中…',
      commitPush: '提交并推送',
      push: '仅推送',
      pushing: '推送中…',
      more: '更多操作',
      all: '全选',
      none: '清空',
      discard: '放弃修改',
      discarding: '放弃中…',
      pull: '拉取',
      pulling: '拉取中…',
      cancel: '取消',
      confirmDiscard: '确认放弃',
      opContinue: '继续',
      opAbort: '中止',
      opSkip: '跳过',
      reset: '恢复默认',
      save: '保存'
    },
    // TortoiseGit 仓库级界面命令：工具栏「日志」按钮与 TortoiseGit 下拉菜单共用。
    tgit: {
      log: '日志',
      logTip: '用 TortoiseGit 显示日志',
      menu: 'TortoiseGit',
      menuLabel: '···',
      repostatus: '版本库状态…',
      revisiongraph: '修订图…',
      fetch: '抓取…',
      pull: '拉取…',
      rebase: '变基…',
      stashsave: '暂存改动…',
      settings: '设置…'
    },
    diff: { truncated: 'diff 已截断', loading: '加载中…', failed: (m) => `无法读取 diff: ${m}` },
    discard: {
      title: '放弃修改？',
      more: (n) => `另有 ${n} 个路径`,
      protected: (n) => `将跳过 ${n} 个未跟踪的嵌套仓库。要处理其中的文件，请切换到对应仓库。`,
      body: (n, fresh) => (n ? `将把 ${n} 个已跟踪文件的索引与工作区还原到 HEAD` : '')
        + (fresh ? `${n ? '，并' : '将'}删除 ${fresh} 个未提交的新文件` : '')
        + '，不可撤销。'
    },
    // A conflicted pull/merge leaves the repo mid-operation: everything else is refused
    // until it is finished, so the pane says which one and offers the two ways out.
    operation: {
      inProgress: (what) => `${what}未完成，其他操作已暂停`,
      hint: '解决冲突并暂存后点「继续」，或「跳过」当前提交，或「中止」回到操作前',
      rebase: '变基',
      merge: '合并',
      'cherry-pick': '拣选',
      revert: '回退',
      am: '应用补丁',
      bisect: '二分'
    },
    toast: {
      generated: (header, truncated) => `生成 ${header}${truncated ? '（diff 已截断）' : ''}`,
      committed: (short, header) => `已提交 ${short} ${header}`,
      submoduleCommitted: (path, short, n) => `子模块 ${path} 已提交 ${short}（${n} 个文件）`,
      submoduleNotPushed: (path) => `子模块 ${path} 推送失败，父仓库未推送`,
      pushed: (short) => `已推送 ${short} (verified)`,
      pushUnverified: (short, ahead) => `推送未确认 ${short} ahead=${ahead}`,
      committedNotPushed: '提交已保存，但推送失败',
      pulled: (n, from, to) => `拉取 ${n} 个提交 ${from}→${to}`,
      upToDate: '已是最新',
      incomplete: (n) => `仍有 ${n} 个文件存在改动`,
      discarded: (n, skipped) => `已放弃 ${n} 个文件`
        + (skipped ? `，跳过 ${skipped} 个受保护或未匹配的路径` : ''),
      failed: (m) => `失败: ${m}`,
      filesFailed: (m) => `加载文件列表失败: ${m}`,
      openFailed: (m) => `无法用编辑器打开: ${m}`,
      folderFailed: (path) => `无法打开目录: ${path}`,
      openWithFailed: (path) => `无法打开: ${path}`,
      opContinued: (what) => `${what}已收尾`,
      opAborted: (what) => `已中止${what}`,
      opSkipped: (what) => `${what}已跳过当前提交`,
      prefsSaved: '设置已保存',
      tgitFailed: (m) => `TortoiseGit 打开失败: ${m}`,
    },
    // 操作日志：后端回报的 git 调用轨迹。结果说明发生了什么，日志说明到底跑了什么。
    log: {
      title: (n) => `操作日志 (${n})`,
      expand: '展开操作日志',
      collapse: '收起操作日志',
      clear: '清空',
      clearTip: '清空操作日志',
      steps: (n) => `${n} 步`,
      showAll: (n) => `显示全部 ${n} 步`,
      submodules: (total, branch, attention) => `子模块 ${total} 个`
        + (branch ? `，跳过 ${branch} 个（在分支上）` : '')
        + (attention ? `，待处理 ${attention} 个` : ''),
      commit: '提交',
      push: '推送',
      pull: '拉取',
      discard: '放弃修改',
      operation: '收尾',
      info: '生成信息'
    },
    settings: {
      intro: '面板行为。保存后立即生效。',
      editorLabel: '打开文件的软件',
      editorHint: '自动 / Winc 优先 Winc，Visual Studio 优先 Visual Studio，未安装或启动失败时回退 VS Code；选 VS Code 则完全不走前两者',
      editorAuto: '自动（Winc 优先）',
      editorWinc: 'Winc',
      editorVscode: 'VS Code',
      editorVisualstudio: 'Visual Studio',
      rowClickLabel: '点击变更行首先打开',
      rowClickHint: '先试所选方式，失败后按 TortoiseGit → 编辑器 → 面板内 diff 的顺序回退；未跟踪文件跳过 TortoiseGit',
      rowClickTgit: 'TortoiseGit',
      rowClickDiff: '面板内 diff',
      rowClickEditor: '编辑器',
      ignoreLabel: '忽略的后缀（逗号分隔）',
      ignoreHint: '文件搜索里隐藏这些后缀，如 .meta 用于 Unity 工程',
      browserToggle: '点击时用浏览器打开',
      browserLabel: '用浏览器打开的后缀（逗号分隔）',
      browserHint: '这些后缀的文件行点击改用系统默认浏览器打开，留空则全部走编辑器',
      openWithLabel: '右侧打开按钮按后缀指定软件',
      openWithHint: '命中后缀用所选编辑器打开，未命中与目录走系统默认程序（目录用文件管理器）',
      openWithSuffix: '后缀，如 .cs',
      openWithUnnamed: '未填后缀',
      openWithAdd: '添加规则',
      openWithEdit: '编辑',
      openWithDone: '完成',
      openWithDelete: '删除',
      pollLabel: '轮询间隔（秒）',
      pollHint: '空闲时按指数退避放大，最长 12 倍',
      depthLabel: '扫描深度',
      depthHint: '工作区往下找仓库的层数'
    }
  },
  en: {
    search: {
      toggle: 'File search',
      expand: 'Expand file search',
      collapse: 'Collapse file search',
      term: 'Filename keyword',
      suffix: 'Suffix, e.g. .py',
      loading: 'Reading files…',
      count: (total, matched) => `${total} files, ${matched} matched`,
      clear: 'Clear',
      clearTip: 'Clear the filters',
      empty: 'No matching file',
      emptyRepo: '(empty repo)'
    },
    git: { noRepo: 'No repository found', loading: 'Reading repository status…', clean: 'Working tree clean', noGit: 'No git repository',
           unreadable: 'Cannot read the repo status' },
    project: {
      pick: 'Pick a project',
      follow: 'Follow the chat',
      empty: 'No project yet',
      title: 'Switch the Git project (a conversation switch follows that chat again)'
    },
    chip: {
      label: 'Git',
      open: 'Open the Git pane',
      offscreen: 'Update the desktop app to open the pane from the status bar'
    },
    remote: {
      menu: 'Switch the branch remote (push and pull together)',
      none: 'No remote',
      loading: 'Reading remotes…',
      empty: 'No remote configured',
      push: 'push',
      pull: 'upstream',
      mismatch: 'push and pull use different remotes',
      switched: (name) => `Branch remote set to ${name}`,
      switchFailed: (why) => `Remote switch failed: ${why}`,
      branchOnly: 'Switch remote branch (branch only, remote unchanged)'
    },
    branch: {
      menu: 'Switch branch',
      none: 'No branch read yet',
      loading: 'Reading branches…',
      empty: 'No local branch',
      detached: 'Detached HEAD',
      gone: 'upstream deleted',
      failed: 'read failed',
      switched: (name) => `Switched to ${name}`,
      switchFailed: (why) => `Switch failed: ${why}`,
      remote: {
        menu: 'Switch remote branch',
        none: 'No upstream',
        loading: 'Reading remote branches…',
        empty: 'No remote branch',
        local: 'local exists',
        created: (name, remote) => `Created local branch ${name} (tracking ${remote})`,
        switched: (name) => `Switched to ${name}`,
        switchFailed: (why) => `Switch failed: ${why}`
      }
    },
    tip: {
      row: 'Click to open the diff (TortoiseGit / the editor)',
      openFile: (name) => `Click to open in the editor (${name})`,
      openHtml: 'Click to open in the default browser',
      openFolder: (path) => `Open in the file manager: ${path}`,
      openWith: 'Open (per-suffix editor if configured, else the system default app)',
      openDir: 'Open this folder in the file manager',
      copyPath: 'Copy the repo-relative path',
      copyName: 'Copy the name and suffix only',
      copied: 'Copied',
      untracked: 'New file: discarding deletes it'
    },
    message: { placeholder: 'Commit message (leave empty to generate one)' },
    button: {
      scan: 'Scanning…',
      refresh: 'Refresh',
      openFolder: 'Open folder',
      generate: 'Generate',
      generating: 'Generating…',
      commit: 'Commit',
      committing: 'Committing…',
      commitPush: 'Commit & push',
      push: 'Push only',
      pushing: 'Pushing…',
      more: 'More actions',
      all: 'Select all',
      none: 'Clear',
      discard: 'Discard',
      discarding: 'Discarding…',
      pull: 'Pull',
      pulling: 'Pulling…',
      cancel: 'Cancel',
      confirmDiscard: 'Discard',
      opContinue: 'Continue',
      opAbort: 'Abort',
      opSkip: 'Skip',
      reset: 'Defaults',
      save: 'Save'
    },
    tgit: {
      log: 'Log',
      logTip: 'Show log in TortoiseGit',
      menu: 'TortoiseGit',
      menuLabel: '···',
      repostatus: 'Check for modifications…',
      revisiongraph: 'Revision graph…',
      fetch: 'Fetch…',
      pull: 'Pull…',
      rebase: 'Rebase…',
      stashsave: 'Stash changes…',
      settings: 'Settings…'
    },
    diff: { truncated: 'diff truncated', loading: 'Loading…', failed: (m) => `Cannot read the diff: ${m}` },
    discard: {
      title: 'Discard changes?',
      more: (n) => `${n} more paths`,
      protected: (n) => `Skipping ${n} untracked nested repositories. Select each repository to manage its files.`,
      body: (n, fresh) => (n ? `Index and work tree of ${n} tracked file(s) go back to HEAD` : '')
        + (fresh ? `${n ? '; ' : ''}${fresh} uncommitted new file(s) are deleted` : '')
        + '. Irreversible.'
    },
    operation: {
      inProgress: (what) => `${what} in progress — other actions are paused`,
      hint: 'Resolve and stage the conflicts, then continue — or skip this commit, or abort',
      rebase: 'Rebase',
      merge: 'Merge',
      'cherry-pick': 'Cherry-pick',
      revert: 'Revert',
      am: 'Patch apply',
      bisect: 'Bisect'
    },
    toast: {
      generated: (header, truncated) => `Generated ${header}${truncated ? ' (diff truncated)' : ''}`,
      committed: (short, header) => `Committed ${short} ${header}`,
      submoduleCommitted: (path, short, n) => `Submodule ${path} committed ${short} (${n} file(s))`,
      submoduleNotPushed: (path) => `Submodule ${path} push failed, parent not pushed`,
      pushed: (short) => `Pushed ${short} (verified)`,
      pushUnverified: (short, ahead) => `Push unconfirmed ${short} ahead=${ahead}`,
      committedNotPushed: 'Commit saved, but the push failed',
      pulled: (n, from, to) => `Pulled ${n} commits ${from}→${to}`,
      upToDate: 'Already up to date',
      incomplete: (n) => `${n} file(s) still have changes`,
      discarded: (n, skipped) => `Discarded changes in ${n} file(s)`
        + (skipped ? `, skipped ${skipped} protected or unmatched path(s)` : ''),
      failed: (m) => `Failed: ${m}`,
      filesFailed: (m) => `Cannot load the file list: ${m}`,
      openFailed: (m) => `Cannot open it in the editor: ${m}`,
      folderFailed: (path) => `Cannot open the folder: ${path}`,
      openWithFailed: (path) => `Cannot open it: ${path}`,
      opContinued: (what) => `${what} finished`,
      opAborted: (what) => `${what} aborted`,
      opSkipped: (what) => `${what} skipped this commit`,
      prefsSaved: 'Settings saved',
      tgitFailed: (m) => `TortoiseGit failed: ${m}`,
    },
    // Operation log: the git trace the backend reports — what a verdict cannot say.
    log: {
      title: (n) => `Operation log (${n})`,
      expand: 'Expand the operation log',
      collapse: 'Collapse the operation log',
      clear: 'Clear',
      clearTip: 'Clear the operation log',
      steps: (n) => `${n} step(s)`,
      showAll: (n) => `Show all ${n} step(s)`,
      submodules: (total, branch, attention) => `${total} submodule(s)`
        + (branch ? `, ${branch} left on a branch` : '')
        + (attention ? `, ${attention} need attention` : ''),
      commit: 'Commit',
      push: 'Push',
      pull: 'Pull',
      discard: 'Discard',
      operation: 'Finish',
      info: 'Message'
    },
    settings: {
      intro: 'Pane behaviour. Changes apply as soon as they are saved.',
      editorLabel: 'Editor for opening files',
      editorHint: 'Auto and Winc both prefer Winc and Visual Studio prefers Visual Studio, each falling back to VS Code when it is missing or fails to start; VS Code never touches the other two',
      editorAuto: 'Auto (Winc first)',
      editorWinc: 'Winc',
      editorVscode: 'VS Code',
      editorVisualstudio: 'Visual Studio',
      rowClickLabel: 'First door when clicking a changed row',
      rowClickHint: 'Tries this first, then falls back in the order TortoiseGit → editor → in-pane diff; untracked rows skip TortoiseGit',
      rowClickTgit: 'TortoiseGit',
      rowClickDiff: 'In-pane diff',
      rowClickEditor: 'Editor',
      ignoreLabel: 'Ignored suffixes (comma separated)',
      ignoreHint: 'Hidden from file search, e.g. .meta for Unity projects',
      browserToggle: 'Open in the browser on click',
      browserLabel: 'Opened in the default browser (comma separated)',
      browserHint: 'Rows with these suffixes open in the OS default browser; empty sends every row to the editor',
      openWithLabel: 'Open-button app by suffix',
      openWithHint: 'A matching suffix opens in the chosen editor; anything unmapped and every directory stay on the OS default app (directories in the file manager)',
      openWithSuffix: 'Suffix, e.g. .cs',
      openWithUnnamed: 'No suffix',
      openWithAdd: 'Add rule',
      openWithEdit: 'Edit',
      openWithDone: 'Done',
      openWithDelete: 'Delete',
      pollLabel: 'Poll interval (seconds)',
      pollHint: 'Backs off exponentially while idle, up to 12x',
      depthLabel: 'Scan depth',
      depthHint: 'Levels searched below the workspace'
    }
  }
}

async function api(path, body) {
  if (!rest) throw new Error('backend not ready')
  const res = body === undefined
    ? await rest(path, { method: 'GET', timeoutMs: GET_TIMEOUT })
    : await rest(path, { method: 'POST', body, timeoutMs: POST_TIMEOUT })
  if (!res || res.ok !== true) {
    const err = new Error((res && res.error) || 'request failed')
    // A failed mutation's trace is the one worth keeping: the error string is a verdict
    // ("diverged: ahead 1, behind 2"), the commands behind it are the evidence.
    if (res && res.log) err.log = res.log
    throw err
  }
  // The envelope carries the trace of the git calls a mutation ran — ride it on the payload so
  // callers read ONE object. Read-only routes never send it, and a refusal has no data at all
  // (its trace arrives on the thrown error above).
  if (Array.isArray(res.log) && res.data && typeof res.data === 'object') res.data.log = res.log
  return res.data
}

const enc = encodeURIComponent
const MUTED = { color: 'var(--ui-text-tertiary)' }
const STROKE = { borderColor: 'var(--ui-stroke-secondary)' }
const MONO = { fontFamily: 'var(--font-mono, ui-monospace)' }

// File-search module: one wrapper stays mounted for both directions — its grid row is
// 1fr open and 0fr closed, and CSS transitions the row to the content's own height, so the
// panel grows and shrinks without a max-height guess. The clipping child carries no padding
// (padding there would leave a sliver at the collapsed end); the panel's padding sits one
// level deeper. Open is 220ms on an expo-out curve with the inner content fading and sliding
// in 30ms behind it; close is a quicker 140ms on an ease-in, with the margin snapping back
// instead of animating a second layout property. Closed also drops the subtree from focus and
// the accessibility tree (visibility: hidden, delayed until the close transition ends) and
// pulls back the flex gap the zero-height wrapper would otherwise add beside its neighbours
// (the pane's gap-2 is 0.5rem), so the closed layout matches a wrapper that was absent.
// `prefers-reduced-motion` drops every transition this stylesheet adds.
const STYLE_ID = 'git-ops-css'
// One motion vocabulary for every transition the plugin adds: an expo-out curve for things
// arriving (open, hover reveal) and an ease-in for things leaving, so the arrow, the panel
// and its content all settle together instead of each keeping Tailwind's default ease.
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
const EASE_IN = 'cubic-bezier(0.4, 0, 1, 1)'
const CSS = `.gitops-search-body {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
  margin-top: -0.5rem;
  contain: layout paint;
  transition:
    grid-template-rows 140ms ${EASE_IN},
    opacity 140ms ${EASE_IN},
    visibility 0s linear 140ms;
}
.gitops-search-body[data-open='true'] {
  grid-template-rows: 1fr;
  opacity: 1;
  visibility: visible;
  margin-top: 0;
  transition:
    grid-template-rows 220ms ${EASE},
    opacity 200ms ${EASE},
    visibility 0s;
}
.gitops-search-body > * {
  min-height: 0;
  overflow: hidden;
}
.gitops-search-content {
  opacity: 0;
  transform: translateY(-6px);
  transition:
    opacity 140ms ${EASE_IN},
    transform 140ms ${EASE_IN};
}
.gitops-search-body[data-open='true'] .gitops-search-content {
  opacity: 1;
  transform: none;
  transition:
    opacity 200ms ${EASE} 30ms,
    transform 220ms ${EASE} 30ms;
}
.gitops-chevron {
  transition: transform 180ms ${EASE};
}
.gitops-row {
  transition: background-color 90ms ease-out;
}
.gitops-repo-row {
  transition: background-color 120ms ease-out, border-color 120ms ease-out;
}
.gitops-repo-row:enabled:not([aria-current]):is(:hover, :focus-visible) {
  background-color: var(--ui-row-hover-background);
}
.gitops-search-results {
  max-height: min(16rem, 25vh);
  scrollbar-gutter: stable;
}
.gitops-search-results[data-reserve='true'] {
  height: min(16rem, 25vh);
}
.gitops-spinner {
  width: 0.75rem;
  height: 0.75rem;
  border: 1.5px solid var(--ui-stroke-secondary);
  border-top-color: var(--ui-accent);
  border-radius: 50%;
}
@keyframes gitops-turn {
  to { transform: rotate(360deg); }
}
@keyframes gitops-check {
  from { opacity: 0; transform: scale(0.7); }
}
@media (prefers-reduced-motion: no-preference) {
  .gitops-spinner { animation: gitops-turn 780ms linear infinite; }
  .gitops-reveal[data-copied='true'] svg { animation: gitops-check 140ms ${EASE}; }
}
.gitops-reveal {
  opacity: 0;
  pointer-events: none;
  transform: translateX(-2px);
  transition: opacity 140ms ease-out, transform 140ms ease-out;
}
.gitops-row:hover .gitops-reveal,
.gitops-row:focus-within .gitops-reveal,
.gitops-reveal[data-copied='true'] {
  opacity: 1;
  pointer-events: auto;
  transform: none;
}
.gitops-actions {
  position: absolute;
  top: 50%;
  right: 4px;
  display: flex;
  align-items: center;
  transform: translateY(-50%);
  pointer-events: none;
}
.gitops-row:hover .gitops-row-main,
.gitops-row:focus-within .gitops-row-main {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 79px), transparent calc(100% - 67px));
  mask-image: linear-gradient(to right, #000 calc(100% - 79px), transparent calc(100% - 67px));
}
@media (prefers-reduced-motion: reduce) {
  .gitops-search-body,
  .gitops-search-body[data-open='true'],
  .gitops-search-content,
  .gitops-search-body[data-open='true'] .gitops-search-content,
  .gitops-chevron,
  .gitops-row,
  .gitops-repo-row,
  .gitops-reveal {
    transition: none;
  }
}`

// One id-addressed <style>: a reload replaces the rule set in place instead of stacking a
// second element. A <style> is not a registered contribution, so disposing the plugin
// (reload/disable) has to remove it itself.
function injectCss(ctx) {
  if (typeof document === 'undefined') return
  let style = document.getElementById(STYLE_ID)
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.head.appendChild(style)
  }
  style.textContent = CSS
  if (typeof ctx.onDispose === 'function') {
    ctx.onDispose(() => { if (ctxRef === ctx) style.remove() })
  }
}

// The SDK helper owns the Electron IPC → Clipboard API → selection-copy ladder. Returns
// whether the write landed so the button can flash its copied state instead of being silent.
async function copyText(text) {
  try {
    await writeClipboardText(text)
    return true
  } catch (err) {
    console.warn('[git-ops] copy', err && err.message)
    return false
  }
}

// Workspace rows get a status-driven text color from the porcelain-v2 XY code
// backend sends (X=index, Y=worktree; whole tokens ?? untracked, !! ignored).
// Checked by severity so a rename-with-edit or staged-delete reads as the more
// destructive status, not the more recent edit.
function codeColor(code) {
  const c = code || ''
  if (c[0] === 'U' || c[1] === 'U') return 'var(--ui-danger)'    // conflict / unmerged
  if (c === '??') return 'var(--ui-cyan)'                          // untracked
  if (c === '!!') return undefined                                 // ignored → default muted
  if (c[0] === 'D' || c[1] === 'D') return 'var(--ui-red)'         // deleted
  if (c[0] === 'R' || c[1] === 'R') return 'var(--ui-blue)'        // renamed
  if (c[0] === 'C' || c[1] === 'C') return 'var(--ui-blue)'        // copied
  if (c[0] === 'A' || c[1] === 'A') return 'var(--ui-green)'       // added
  if (c[0] === 'T' || c[1] === 'T') return 'var(--ui-orange)'      // type changed
  if (c[0] === 'M' || c[1] === 'M') return 'var(--ui-yellow)'      // modified
  return undefined
}

// A path HEAD has never seen is a new file — untracked, an add in either column (staged,
// or intent-to-add), or a copy. Discard deletes it (unstaging first), so the confirm dialog
// counts these rows separately to say they go with the tracked work.
function isNewFile(code) {
  const c = code || ''
  return c === '??' || c.slice(0, 2).includes('A') || c[0] === 'C'
}

// Small inline SVGs for the tree. currentColor keeps them theme-aware; the two slots
// share a fixed width so folder and file NAMES align at every depth.
function FolderIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 14, height: 14,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-text-secondary)' },
    children: jsx('path', {
      d: 'M1.5 4.5A1.5 1.5 0 0 1 3 3h2.9l1.5 1.5H13a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 13 13H3a1.5 1.5 0 0 1-1.5-1.5V4.5Z',
      stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round'
    })
  })
}

function FileIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 14, height: 14,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-text-tertiary)' },
    children: jsx('path', {
      d: 'M5 1.5h3.7L12 4.8V13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V2.5A1 1 0 0 1 5 1.5Z',
      stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round'
    })
  })
}

// Same fixed 13px slot in the 24px row as the folder/file glyphs, so the tree's names
// keep their column when the hover-only button appears.
function CopyIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 13, height: 13,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-text-tertiary)' },
    children: jsx('path', {
      d: 'M6.5 1.5H11a1 1 0 0 1 1 1V7M4.5 4.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z',
      stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round'
    })
  })
}

// The same 13px slot as the copy glyph: a green check while the copied state holds.
function CheckIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 13, height: 13,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-green)' },
    children: jsx('path', {
      d: 'M3.5 8.5 6.5 11.5 12.5 4.5',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round'
    })
  })
}

// The name door's glyph: text lines rather than the copy squares, so the two copy buttons
// sitting side by side are told apart at a glance; same 13px slot.
function NameIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 13, height: 13,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-text-tertiary)' },
    children: jsx('path', {
      d: 'M3.5 4.5h9M3.5 8h6.5M3.5 11.5h4',
      stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round'
    })
  })
}

const COPIED_MS = 1200

// One clipboard behaviour, two payloads: the repo-relative path and the bare name. Shared by the
// changed-file rows and the search/tree rows (directories included). Its reveal and hit area are
// pure CSS (`.gitops-reveal` / `.gitops-row:hover`), so hovering a row costs no React render and
// the fade starts on the same frame as the pointer; a click answers with a check for a moment
// (kept visible via `data-copied` if the pointer leaves).
function CopyButton({ icon: Icon, text, tip }) {
  const t = usePluginI18n(ID)
  const [copied, setCopied] = useState(false)
  const cancelRef = useRef(null)
  useEffect(() => () => { if (cancelRef.current) cancelRef.current() }, [])
  const label = copied ? t('tip.copied') : t(tip)
  return jsx('button', {
    type: 'button',
    className: 'gitops-reveal ml-1 shrink-0 cursor-pointer rounded px-1 py-0.5',
    'data-copied': copied ? 'true' : 'false',
    title: label,
    'aria-label': label,
    onClick: async (e) => {
      e.stopPropagation()
      if (!(await copyText(text))) return
      setCopied(true)
      if (cancelRef.current) cancelRef.current()
      cancelRef.current = scopedTimeout(() => {
        cancelRef.current = null
        setCopied(false)
      }, COPIED_MS)
    },
    children: copied ? jsx(CheckIcon, {}) : jsx(Icon, {})
  })
}

// The last path segment — name + suffix, no directory. A trailing slash (an untracked directory
// git reports as `dir/`) is dropped first.
function baseName(path) {
  return String(path || '').replace(/\/+$/, '').split('/').pop() || ''
}

// Both doors sit side by side on every row: the whole repo-relative path, and the bare name.
function CopyPathButton({ path }) {
  return jsx(CopyButton, { icon: CopyIcon, text: path, tip: 'tip.copyPath' })
}

function CopyNameButton({ path }) {
  return jsx(CopyButton, { icon: NameIcon, text: baseName(path), tip: 'tip.copyName' })
}

// A file/arrow-out glyph for the row's OS door — same 13px slot as the copy glyph, so the
// two right-hand buttons line up in every row.
function OpenIcon() {
  return jsx('svg', {
    className: 'shrink-0', viewBox: '0 0 16 16', width: 13, height: 13,
    fill: 'none', 'aria-hidden': true, style: { color: 'var(--ui-text-tertiary)' },
    children: jsx('path', {
      d: 'M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5',
      stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round'
    })
  })
}

// The row's OS door: a file opens in whatever app the OS associates with it, a directory in
// the file manager (the backend-independent renderer door `ctx.os.openExternal`, bare absolute
// path). Shares the copy button's hover reveal; stopPropagation keeps the row's own click
// (diff / editor / expand) from firing too.
function OpenPathButton({ isDir, onOpen, path }) {
  const t = usePluginI18n(ID)
  const label = t(isDir ? 'tip.openDir' : 'tip.openWith')
  return jsx('button', {
    type: 'button',
    className: 'gitops-reveal ml-1 shrink-0 cursor-pointer rounded px-1 py-0.5',
    title: label,
    'aria-label': label,
    onClick: (e) => {
      e.stopPropagation()
      void onOpen(path, isDir)
    },
    children: jsx(OpenIcon, {})
  })
}

function Row({ children, style }) {
  return jsx('div', { className: 'flex items-center gap-2', style, children })
}

// The native review pane ships this control as SplitButton (components/ui/split-button.tsx
// in the app): the primary half runs the current default, the caret opens the alternates and
// picking one makes it the new default. The SDK exports the parts (Button / DropdownMenu /
// Codicon) but not the component, so this is that same shape built from them.
// Core draws the caret as a second filled button (variant inherited, border-l seam). Here the
// two halves keep the SAME fill at full strength — an earlier pass dimmed the caret with
// `opacity-70`, and a half-transparent green over a dark pane reads as a washed-out smudge
// (user: 「还是有点丑」), not as a designed grouping. Rank is carried by two cheaper signals
// instead: a gentler glyph and a fixed narrow zone. Never re-add a whole-button `opacity-*`
// here; dim the GLYPH (`text-primary-foreground/80`) when it must read as secondary.
// The two halves are plain siblings spaced by the row's own `gap-1` — no seam, no shared border,
// each half rounded on all four corners. Matching the 4px rhythm is what makes the caret line up
// with the rest of the toolbar instead of reading as a fused appendage (user: 「间距和其他的
// 按钮对齐」). Keep the zone at `w-5` so the caret stays a small icon button, not an extra tab.
const SHIP_ACTIONS = ['commit', 'commitPush', 'push']
// TortoiseGit 下拉菜单的仓库级命令：名字对应后端 TGIT_COMMANDS 白名单与 i18n 键。
const TGIT_MENU = ['repostatus', 'revisiongraph', 'fetch', 'pull', 'rebase', 'stashsave', 'settings']

function ShipSplit({ value, busy, disabled, commitDisabled, onValueChange, onTrigger }) {
  const t = usePluginI18n(ID)
  const active = SHIP_ACTIONS.includes(value) ? value : 'commitPush'
  const label = (id) => (id === 'commit' ? t('button.commit')
    : id === 'push' ? t('button.push') : t('button.commitPush'))
  const progress = busy === 'commit' ? t('button.committing')
    : busy === 'push' ? t('button.pushing') : ''
  // Push is repo-level: the only action that does not need a checked file.
  const needsPicked = active !== 'push'
  return jsxs('div', { className: 'flex min-w-0 flex-1 gap-1', children: [
    jsx(Button, {
      size: 'sm',
      className: 'min-w-0 flex-1',
      disabled: disabled || (needsPicked && commitDisabled),
      onClick: () => onTrigger(active),
      children: jsx('span', { className: 'truncate', children: progress || label(active) })
    }),
    jsxs(DropdownMenu, { children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsx(Button, {
          size: 'sm',
          'aria-label': t('button.more'),
          className: 'shrink-0 w-5 px-0 text-primary-foreground/80',
          disabled,
          children: jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'end',
        className: 'min-w-44',
        children: SHIP_ACTIONS.map((id) => jsxs(DropdownMenuItem, {
          disabled: disabled || (id !== 'push' && commitDisabled),
          onSelect: () => { if (disabled) return; onValueChange(id); onTrigger(id) },
          children: [
            jsx('span', { className: 'flex-1 truncate', children: label(id) }),
            id === active
              ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
              : null
          ]
        }, id))
      })
    ] })
  ] })
}

function diffColor(line) {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return 'var(--ui-text-tertiary)'
  if (line.startsWith('+')) return 'var(--ui-green)'
  if (line.startsWith('-')) return 'var(--ui-red)'
  return 'var(--ui-text-secondary)'
}

// Preserve the text (including blank lines) for selection and copying.
// A large added file needs one colored span, not one DOM node per line.
const DiffBody = memo(function DiffBody({ text }) {
  const lines = (text || '').split('\n')
  const blocks = []
  for (let i = 0; i < lines.length;) {
    const start = i
    const color = diffColor(lines[i++])
    while (i < lines.length && diffColor(lines[i]) === color) i += 1
    const content = lines.slice(start, i).join('\n')
    blocks.push(jsx('span', { style: { color }, children: i < lines.length ? content + '\n' : content }, start))
  }
  return jsx('pre', {
    className: 'max-h-[60vh] overflow-auto rounded border p-2 text-xs leading-5',
    style: { ...MONO, ...STROKE },
    children: blocks
  })
})

// Windowed rows follow scroll through one animation frame: scroll events fire several times
// a frame, and a scroll that stays inside the same 24px row band changes nothing the list
// would draw — the state update (and the re-render it would cause) is skipped then.
function useWindowScroll(total, virtual, query = '') {
  const ref = useRef(null)
  const [view, setView] = useState({ top: 0, height: 320 })
  const pending = useRef(0)
  const raf = useRef(0)
  const lastQuery = useRef(query)
  // Shrinking a list can clamp scrollTop without a virtual scroll event,
  // especially across the virtualization threshold. Retire the old frame
  // and read the actual viewport before the next paint.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (lastQuery.current !== query) el.scrollTop = 0
    lastQuery.current = query
    if (virtual) {
      const top = el.scrollTop
      const height = el.clientHeight || 320
      setView((v) => v.top === top && v.height === height ? v : { top, height })
    }
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current)
      raf.current = 0
    }
  }, [total, virtual, query])
  useEffect(() => {
    const el = ref.current
    if (!virtual || !el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const height = el.clientHeight || 320
      setView((v) => v.height === height ? v : { ...v, height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [virtual])
  const onScroll = (e) => {
    if (!virtual) return
    // Read scrollTop before the event's currentTarget is nulled, not inside the rAF callback.
    pending.current = e.currentTarget ? e.currentTarget.scrollTop : 0
    if (raf.current) return
    raf.current = requestAnimationFrame(() => {
      raf.current = 0
      const top = pending.current
      setView((v) => {
        const start = Math.max(0, Math.floor(top / ROW) - 6)
        const end = Math.min(total, Math.ceil((top + v.height) / ROW) + 6)
        const oldStart = Math.max(0, Math.floor(v.top / ROW) - 6)
        const oldEnd = Math.min(total, Math.ceil((v.top + v.height) / ROW) + 6)
        return start === oldStart && end === oldEnd ? v : { ...v, top }
      })
    })
  }
  const start = virtual ? Math.max(0, Math.floor(view.top / ROW) - 6) : 0
  const end = virtual ? Math.min(total, Math.ceil((view.top + view.height) / ROW) + 6) : total
  return { ref, start, end, onScroll }
}

// Scrolling by one row mounts just the newcomer. Pass the checked bit
// separately so a selection change doesn't invalidate all visible rows.
const FileRow = memo(function FileRow({ f, checked, tip, onPick, onOpen, onOpenWith }) {
  const stColor = codeColor(f.code)
  const stStyle = stColor ? { color: stColor } : undefined
  return jsxs('div', {
    className: 'gitops-row flex items-center gap-2 rounded px-1 text-xs hover:bg-(--ui-row-hover-background)',
    style: { height: ROW, position: 'relative' },
    children: [
      jsx('input', {
        type: 'checkbox',
        className: 'cursor-pointer',
        'aria-label': f.path,
        checked,
        onChange: (e) => onPick(f.path, e.target.checked)
      }),
      jsx('button', {
        type: 'button',
        className: 'gitops-row-main flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left',
        title: `${f.path} · ${tip}`,
        onClick: () => void onOpen(f.path, f.code),
        children: [
          jsx('span', { style: { ...MONO, ...(stColor ? { color: stColor } : MUTED) }, children: f.code }),
          jsx('span', { className: 'truncate font-medium', style: stStyle,
            children: f.path.endsWith('/') ? f.path.slice(0, -1).split('/').pop() + '/' : f.path.split('/').pop() })
        ]
      }),
      // Same doors as a tree row: the row body opens the diff, so the OS default handler and
      // the repo-relative path copy each need their own button. Pure CSS reveal (see
      // `.gitops-reveal`), so the row hover costs no render and the hit area turns clickable
      // in the same style pass. A deletion has nothing on disk to hand over, so its open
      // button is left out.
      // Laid over the row's right edge rather than in its flex flow: an in-flow pair reserves
      // its width even while invisible, which cut a long name short of the right edge. The
      // row is `position: relative`; the actions container takes no hit area until hover.
      jsxs('span', {
        className: 'gitops-actions',
        children: [
          isDeletedCode(f.code) ? null : jsx(OpenPathButton, { path: f.path, onOpen: onOpenWith }),
          jsx(CopyPathButton, { path: f.path }),
          jsx(CopyNameButton, { path: f.path })
        ]
      })
    ]
  })
})

// Rows are windowed past VIRTUAL_AFTER entries: a repo with thousands of dirty files
// must not put thousands of checkboxes in the DOM on every status poll. `pickedSet` is a
// Set, never the array: `picked.includes()` inside a row is O(picked) per row, which a
// repo with hundreds of selected files felt on every render. Memoised: typing in the commit
// message or the search inputs re-renders the pane every keystroke, and the list must not
// follow it while none of its props moved.
const FileList = memo(function FileList({ browserSuffixes, files, pickedSet, onPick, onOpen, onOpenWith }) {
  const t = usePluginI18n(ID)
  const total = files.length
  const virtual = total > VIRTUAL_AFTER
  const { ref, start, end, onScroll } = useWindowScroll(total, virtual)
  const renderRow = (f) => jsx(FileRow, {
    f, checked: pickedSet.has(f.path), onPick, onOpen, onOpenWith,
    tip: t(isBrowserFile(f.path, browserSuffixes) && !isDeletedCode(f.code) ? 'tip.openHtml'
      : isNewFile(f.code) ? 'tip.untracked' : 'tip.row')
  }, f.path + f.code)
  return jsx('div', {
    ref,
    onScroll,
    className: 'flex-1 overflow-auto rounded border p-1',
    style: { ...STROKE, minHeight: 2 * ROW + 10 },
    children: jsx('div', {
      style: virtual ? { position: 'relative', height: total * ROW } : undefined,
      children: jsx('div', {
        style: virtual ? { position: 'absolute', top: start * ROW, left: 0, right: 0 } : undefined,
        children: files.slice(start, end).map(renderRow)
      })
    })
  })
})

// Paths are sorted once by readFiles. Descendants of a directory therefore
// occupy a contiguous range. Build and sort only the children of expanded
// folders, retaining the ranges for the next toggle.
function directoryRows(paths, dir) {
  if (dir.children) return dir.children
  const rows = []
  const offset = dir.path ? dir.path.length + 1 : 0
  for (let i = dir.start; i < dir.end;) {
    const path = paths[i]
    // Git may report an entire untracked repository as "folder/".
    // The folder row was already drawn. It has no empty file beneath it.
    if (path.length === offset) { i += 1; continue }
    const slash = path.indexOf('/', offset)
    if (slash === -1) {
      rows.push({ path, name: path.slice(offset), depth: dir.depth + 1, isDir: false })
      i += 1
      continue
    }
    const prefix = path.slice(0, slash + 1)
    const start = i++
    while (i < dir.end && paths[i].startsWith(prefix)) i += 1
    rows.push({ path: path.slice(0, slash), name: path.slice(offset, slash),
      depth: dir.depth + 1, isDir: true, start, end: i })
  }
  dir.children = rows.sort((a, b) =>
    a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1)
  return dir.children
}

function treeRows(paths, root, expanded) {
  const rows = []
  const walk = (parent) => {
    for (const child of directoryRows(paths, parent)) {
      rows.push(child)
      if (child.isDir && expanded.has(child.path)) walk(child)
    }
  }
  walk(root)
  return rows
}

const SearchRow = memo(function SearchRow({ item, isOpen, tip, toggle, onOpen, onOpenWith }) {
  const it = typeof item === 'string' ? { path: item, name: item, depth: 0, isDir: false } : item
  return jsxs('div', {
    className: 'gitops-row flex min-w-0 cursor-pointer items-center gap-2 rounded px-1 text-xs hover:bg-(--ui-row-hover-background)',
    style: { height: ROW, paddingLeft: 4 + it.depth * 12, position: 'relative' },
    title: it.isDir ? it.path : `${it.path} · ${tip}`,
    children: [
      jsxs('button', {
        type: 'button',
        className: 'gitops-row-main flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left',
        'aria-expanded': it.isDir ? isOpen : undefined,
        onClick: () => (it.isDir ? toggle(it.path) : void onOpen(it.path)),
        children: [
          it.isDir
            ? jsx('svg', {
                className: 'gitops-chevron shrink-0 text-(--ui-text-tertiary)',
                style: { transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)', width: 14, height: 14 },
                viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
                children: jsx('path', { d: 'M6 4l4 4-4 4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })
              })
            : jsx('span', { className: 'shrink-0', style: { width: 14 } }),
          it.isDir ? jsx(FolderIcon, {}) : jsx(FileIcon, {}),
          jsx('span', {
            className: 'min-w-0 flex-1 truncate font-medium',
            style: it.isDir ? undefined : MUTED,
            children: it.name
          })
        ]
      }),
      // The row opens the file (or toggles the folder), so the OS default handler and the
      // repo-relative path copy each need their own door — directory rows included (a
      // directory hands to the file manager). Pure CSS reveal (see `.gitops-reveal`).
      jsxs('span', {
        className: 'gitops-actions',
        children: [
          jsx(OpenPathButton, { path: it.path, isDir: it.isDir, onOpen: onOpenWith }),
          jsx(CopyPathButton, { path: it.path }),
          jsx(CopyNameButton, { path: it.path })
        ]
      })
    ]
  })
})

const SearchList = memo(function SearchList({ all, browserSuffixes, files, filterActive, query, loading, onOpen, onOpenWith }) {
  const t = usePluginI18n(ID)
  // Only the tooltip needs it: which editor a file row opens comes from the /open door the
  // pane sends, so the tree quotes that same preference instead of a fixed "Winc / VS Code".
  const editor = useValue($prefs).editor
  const [open, setOpen] = useState(() => new Set())
  const root = useMemo(() => ({ path: '', depth: -1, start: 0, end: all.length }), [all])
  const toggle = useCallback((path) => {
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path); else next.add(path)
      return next
    })
  }, [])
  // In flat search mode keep path strings until the visible window is known.
  const items = useMemo(() => filterActive ? files : treeRows(all, root, open),
    [filterActive, files, all, root, open])
  const total = items.length
  const virtual = total > VIRTUAL_AFTER
  const { ref, start, end, onScroll } = useWindowScroll(total, virtual, query)
  const htmlTip = t('tip.openHtml')
  const editorTip = t('tip.openFile', editorName(editor))
  const fileTip = (path) => (isBrowserFile(path, browserSuffixes) ? htmlTip : editorTip)
  const renderRow = (item) => jsx(SearchRow, {
    item, isOpen: !filterActive && item.isDir && open.has(item.path),
    tip: item.isDir ? '' : fileTip(filterActive ? item : item.path),
    toggle, onOpen, onOpenWith
  }, filterActive ? item : item.path)
  return jsx('div', {
    ref,
    onScroll,
    // Keep the flat results steady while typing. An unfiltered tree with
    // thousands of files may occupy only a single collapsed directory row.
    className: 'gitops-search-results min-h-0 overflow-auto rounded border p-1',
    'data-reserve': filterActive && all.length >= 10 ? 'true' : 'false',
    'aria-busy': loading,
    style: STROKE,
    children: total
      ? jsx('div', {
          style: virtual ? { position: 'relative', height: total * ROW } : undefined,
          children: jsx('div', {
            style: virtual ? { position: 'absolute', top: start * ROW, left: 0, right: 0 } : undefined,
            children: items.slice(start, end).map(renderRow)
          })
        })
      : jsx('div', { className: 'p-1', style: MUTED,
          children: loading ? t('search.loading') : filterActive ? t('search.empty') : t('search.emptyRepo') })
  })
})

// ── operation log ────────────────────────────────────────────────────────
// What each mutation actually RAN, as the backend recorded it (`log` on the answer). A
// toast states the outcome; the drawer holds the evidence behind it — the only way to
// answer "why did the pull skip my submodule". Foldable, per session, never stored.

const LOG_MAX = 20

// A trace entry the backend cut short carries no `ms`; a missing number renders as nothing
// rather than a 0ms that reads like a real measurement.
const fmtMs = (ms) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const n = Number(ms)
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`
}
const clockOf = (at) => new Date(at).toLocaleTimeString([], { hour12: false })

// One git call: the command line always, its output only on demand — a pull runs a dozen
// calls and most print nothing.
function LogStep({ step, top }) {
  const [open, setOpen] = useState(false)
  const detail = step.out || step.err || step.error
  const failed = Boolean(step.error) || (step.code != null && step.code !== 0)
  const spend = fmtMs(step.ms)
  return jsxs('div', {
    style: top ? { borderTop: '1px solid var(--ui-stroke-secondary)' } : undefined,
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2 px-1 py-0.5 text-xs',
        title: step.cwd || '',
        onClick: detail ? () => setOpen((o) => !o) : undefined,
        style: detail ? { cursor: 'pointer' } : undefined,
        children: [
          jsx('span', { className: 'shrink-0', style: MUTED,
            children: detail ? (open ? '▾' : '▸') : ' ' }),
          jsx('span', { className: 'min-w-0 flex-1 truncate', style: MONO, children: step.cmd }),
          step.code != null
            ? jsx('span', { className: 'shrink-0 tabular-nums',
                style: failed ? { color: 'var(--ui-red)' } : MUTED,
                children: `exit ${step.code}` })
            : null,
          spend
            ? jsx('span', { className: 'shrink-0 tabular-nums', style: MUTED, children: spend })
            : null
        ]
      }),
      open && detail
        ? jsx('pre', {
            className: 'max-h-40 overflow-auto whitespace-pre-wrap break-all px-2 pb-1 text-xs leading-4',
            style: { ...MONO, color: 'var(--ui-text-secondary)' },
            children: [step.out, step.err, step.error].filter(Boolean).join('\n')
          })
        : null
    ]
  })
}

// One mutation: its verdict line, the submodule summary when the backend sent one, then
// each git call. The repo is the work tree the call acted on — a commit steps into a
// submodule, so one action can produce groups for two repos.
// A group can carry up to TRACE_LIMIT (200) steps: a batch pull runs hundreds of git
// commands, and rendering all of them on every log append janked the drawer. The newest
// LOG_STEP_CAP rows paint first; the full list is one click away.
const LOG_STEP_CAP = 40

const LogGroup = memo(function LogGroup({ group, label, stepsText }) {
  const t = usePluginI18n(ID)
  const [allSteps, setAllSteps] = useState(false)
  // One junk entry from a future backend must not blank the whole pane: coerce it to a
  // command-shaped row instead of reading `.cmd` off a string.
  const steps = group.steps.map((step) => (step && typeof step === 'object' ? step : { cmd: String(step) }))
  const hidden = allSteps ? 0 : Math.max(0, steps.length - LOG_STEP_CAP)
  const shown = hidden ? steps.slice(hidden) : steps
  return jsxs('div', { className: 'pb-1', children: [
    jsxs('div', { className: 'flex items-center gap-2 px-1 py-0.5 text-xs', children: [
      jsx('span', { className: 'shrink-0 font-medium', children: label }),
      jsx('span', { className: 'min-w-0 flex-1 truncate', style: MUTED,
        children: group.repo ? group.repo.replace(/\\/g, '/').split('/').filter(Boolean).pop() : '' }),
      group.error
        ? jsx('span', { className: 'shrink-0', style: { color: 'var(--ui-red)' }, children: '✗' })
        : null,
      stepsText ? jsx('span', { className: 'shrink-0 tabular-nums', style: MUTED, children: stepsText }) : null,
      jsx('span', { className: 'shrink-0 tabular-nums', style: MUTED, children: clockOf(group.at) })
    ]}),
    group.error
      ? jsx('div', { className: 'px-1 text-xs', style: { color: 'var(--ui-red)' }, children: group.error })
      : null,
    group.note ? jsx('div', { className: 'px-1 text-xs', style: MUTED, children: group.note }) : null,
    hidden
      ? jsx('button', {
          type: 'button',
          onClick: () => setAllSteps(true),
          className: 'px-1 py-0.5 text-xs hover:bg-(--ui-row-hover-background)',
          style: MUTED,
          children: t('log.showAll', steps.length)
        })
      : null,
    ...shown.map((step, i) => jsx(LogStep, { step, top: hidden ? true : i > 0 }, `${group.id}:${hidden + i}`))
  ]})
})

// The drawer itself: one header row that folds, a Clear button, the groups. Rendered only
// once something has been logged — a permanent empty box would cost pane height nothing
// needs.
function LogPanel({ groups, open, onToggle, onClear, t }) {
  return jsxs('div', {
    className: 'shrink-0 rounded border',
    style: { ...STROKE, background: 'var(--ui-bg-tertiary)' },
    children: [
      jsxs('div', { className: 'flex items-center gap-1 px-1 py-0.5', children: [
        jsx('button', {
          type: 'button',
          onClick: onToggle,
          className: 'flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-xs',
          title: open ? t('log.collapse') : t('log.expand'),
          children: [
            jsx('span', { className: 'shrink-0', style: MUTED, children: open ? '▾' : '▸' }),
            jsx('span', { style: MUTED, children: t('log.title', groups.length) })
          ]
        }),
        jsx('button', {
          type: 'button',
          onClick: onClear,
          className: 'shrink-0 rounded px-1 py-0.5 text-xs hover:bg-(--ui-row-hover-background)',
          style: MUTED,
          title: t('log.clearTip'),
          children: t('log.clear')
        })
      ]}),
      open
        ? jsx('div', {
            className: 'max-h-40 overflow-auto px-1 pb-1',
            style: { borderTop: '1px solid var(--ui-stroke-secondary)' },
            children: groups.map((g) => jsx(LogGroup, {
              group: g,
              label: t(`log.${g.kind}`),
              stepsText: g.steps.length ? t('log.steps', g.steps.length) : ''
            }, g.id))
          })
        : null
    ]
  })
}

// Core's own status-bar chip chrome (app/shell/statusbar-controls.tsx `STATUSBAR_ACTION_CLASS`).
// Copied verbatim: every utility below is emitted from app source, so it exists in the build —
// an invented class would be an inert string.
const STATUSBAR_CHIP_CLASS = 'inline-flex h-full items-center gap-1 rounded-none px-1.5 text-[0.6875rem]'
  + ' text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover)'
  + ' hover:text-foreground disabled:cursor-default disabled:opacity-45'

// Open a pane the way the app itself does it: `revealPane` un-collapses the side column,
// un-dismisses a tab the user closed, restores a minimized zone and fronts the pane. The
// plugin cannot reach the pane tree any other way (browsing it needs a core import).
function openGitPane() {
  if (typeof host.revealPane !== 'function') return false
  try {
    host.revealPane(GIT_PANE_ID)
    return true
  } catch (err) {
    console.warn('[git-ops] revealPane', err && err.message)
    return false
  }
}

// The composer's coding-status bar — the branch glyph, branch name and ±/↑↓ counts right above
// the input — is core chrome whose clicks all call core's onOpen → toggleReview (the 审查 pane);
// there is no plugin contribution slot anywhere near it. A CAPTURE-phase listener on the
// document redirects those three targets to THIS plugin's pane: React 19 roots its handlers at
// #root, so a document capture listener runs first and stopPropagation() keeps core's onOpen
// from firing. Cost: `coding-status-bar`, `.status-row-icon` and the `contents` button class are
// core markup — a rename in core silently restores the native review pane. Everything else in
// the row (branch kebab, session-branches chip, copy button) keeps its own verb, and a host
// with no `revealPane` door is left untouched so the native target still works there.
const REVIEW_ROW_SELECTOR = '.coding-status-bar'
const PANE_ROOT_SELECTOR = '[data-gitops="pane"]'
const PANE_FLASH_MS = 220

// The three nodes core wires to onOpen: its two `contents` buttons (branch name, diff counts)
// and the leading glyph button sitting in the row's `.status-row-icon` slot.
function isReviewTrigger(button, row) {
  if (!button || !row.contains(button)) return false
  if (button.classList && button.classList.contains('contents')) return true
  const slot = button.closest ? button.closest('.status-row-icon') : null
  return Boolean(slot && row.contains(slot))
}

// Two quick pulses of an accent ring along the pane's own edge (inset, so nothing reflows).
// The colour is the live theme's accent; a system asking for reduced motion gets no flash.
let paneFlash = null
function flashGitPane() {
  if (typeof document === 'undefined') return false
  const panes = typeof document.querySelectorAll === 'function' ? [...document.querySelectorAll(PANE_ROOT_SELECTOR)] : []
  const el = panes.find((n) => typeof n.getClientRects === 'function' && n.getClientRects().length > 0) || panes[0]
  if (!el || typeof el.animate !== 'function') return false
  try {
    const reduce = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce) return false
    if (paneFlash) paneFlash.cancel()
    const accent = (typeof getComputedStyle === 'function' && getComputedStyle(el).getPropertyValue('--ui-accent').trim())
      || 'rgb(0, 83, 253)'
    paneFlash = el.animate(
      [{ boxShadow: 'inset 0 0 0 2px transparent' }, { boxShadow: `inset 0 0 0 2px ${accent}` }],
      { duration: PANE_FLASH_MS, iterations: 4, direction: 'alternate', easing: 'ease-in-out' }
    )
    return true
  } catch (err) {
    console.warn('[git-ops] pane flash', err && err.message)
    return false
  }
}

// A click on the coding bar's review targets opens/fronts this plugin's pane instead of core's
// review pane: pane already on screen → flash it; otherwise reveal it (un-collapse the column,
// un-dismiss the tab, front the pane — the same door the status-bar chip uses).
function installReviewRedirect(ctx) {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
  const onClick = (event) => {
    if (!event || event.defaultPrevented || event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (typeof host.revealPane !== 'function') return
    const target = event.target
    const el = target && target.nodeType === 1 ? target : (target && target.parentElement) || null
    const row = el && typeof el.closest === 'function' ? el.closest(REVIEW_ROW_SELECTOR) : null
    if (!row) return
    const button = typeof el.closest === 'function' ? el.closest('button') : null
    if (!isReviewTrigger(button, row)) return
    event.preventDefault()
    event.stopPropagation()
    if (PANE_VISIBLE.get()) flashGitPane()
    else openGitPane()
  }
  document.addEventListener('click', onClick, true)
  if (typeof ctx.onDispose === 'function') ctx.onDispose(() => document.removeEventListener('click', onClick, true))
}

// Bottom status bar: one click opens/fronts the Git pane. Branch + dirty count are shown
// only while that pane is the one on screen (it wrote them a moment ago) — the chip has no
// poller of its own, so a closed pane never leaves a stale branch under the chat. The pane
// carries the branch switcher itself (`BranchMenu` below), where the repo is already known.
function GitStatusChip() {
  const t = usePluginI18n(ID)
  const onScreen = useValue(PANE_VISIBLE)
  const status = useValue($paneStatus)
  const live = onScreen && status && status.branch
  const label = live ? `${status.branch}${status.dirty ? ` *${status.dirty}` : ''}` : t('chip.label')
  return jsxs('button', {
    type: 'button',
    title: t('chip.open'),
    className: onScreen ? `${STATUSBAR_CHIP_CLASS} bg-(--ui-bg-tertiary) text-foreground` : STATUSBAR_CHIP_CLASS,
    'data-gitops': 'status-chip',
    onClick: () => {
      if (!openGitPane()) notifyGit({ kind: 'info', message: t('chip.offscreen') })
    },
    children: [
      jsx(Codicon, { name: 'git-branch', size: '0.8rem' }),
      jsx('span', { className: 'truncate', children: label })
    ]
  })
}

// The pane's branch switcher: the branch currently out, and one click to a menu of the
// repo's LOCAL branches. The list is fetched when the menu OPENS (never by a timer — the
// pane's own status poll already keeps the label honest), and a pick posts `git switch`
// through the backend, which applies git's own work-tree policy: uncommitted work comes
// along, and git's refusal names the path the switch would overwrite.
function BranchMenu({ repo, cwd, branch, disabled, onSwitched, onBusy }) {
  const t = usePluginI18n(ID)
  const [open, setOpen] = useState(false)
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  // A switch in flight owns the trigger: a second pick would post a second `git switch` that
  // races the first inside the backend lock, so both the rows and the trigger stay shut.
  const [switching, setSwitching] = useState(false)
  // Only the newest open may write: a second open makes an older answer moot.
  const seq = useRef(0)
  // The pane outlives nothing here: the branch menu is remounted when the repo changes
  // (`key`), and a closed pane unmounts it — a late answer must not notify from a dead one.
  // The setup re-arms the flag: React 18 StrictMode runs setup → cleanup → setup in dev, and
  // a cleanup-only effect would leave the remounted instance permanently "dead".
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true

    return () => { alive.current = false }
  }, [])
  const busy = Boolean(disabled) || switching

  const load = useCallback(async () => {
    if (!repo) return
    const mine = ++seq.current
    setLoading(true)
    setError('')
    setListing(null)
    try {
      const data = await api(`/branches?repo=${enc(repo)}&cwd=${enc(cwd || repo)}`)
      if (!alive.current || mine !== seq.current) return
      setListing(data)
    } catch (err) {
      if (!alive.current || mine !== seq.current) return
      setError(err.message)
    } finally {
      if (alive.current && mine === seq.current) setLoading(false)
    }
  }, [repo, cwd])

  const pick = useCallback(async (name) => {
    // A second pick can arrive before React paints the disabled trigger.
    if (!repo || !name || busy || onBusy?.(true) === false) return
    setSwitching(true)
    try {
      const data = await api('/branch', { repo, branch: name, cwd: cwd || repo })
      if (!alive.current) return
      setOpen(false)
      notifyGit({ kind: 'success', message: t('branch.switched', data.branch) })
      await onSwitched(data)
    } catch (err) {
      if (!alive.current) return
      notifyGit({ kind: 'error', message: t('branch.switchFailed', err.message) })
    } finally {
      if (alive.current) setSwitching(false)
      if (onBusy) onBusy(false)
    }
  }, [repo, cwd, busy, t, onSwitched, onBusy])

  const rows = listing ? listing.branches : []
  const current = listing && listing.current

  return jsxs(DropdownMenu, {
    open,
    onOpenChange: (next) => {
      if (next && (busy || !repo)) return
      setOpen(next)
      if (next) void load()
    },
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs('button', {
          type: 'button',
          disabled: busy || !repo,
          title: t('branch.menu'),
          'data-gitops': 'branch-menu',
          className: 'flex w-full shrink-0 items-center gap-1 rounded border px-1.5 py-1 text-left text-xs'
            + ' hover:bg-(--ui-row-hover-background) disabled:opacity-40',
          style: { ...STROKE, color: 'var(--ui-text-primary)' },
          children: [
            jsx(Codicon, { name: 'git-branch', size: '0.8rem' }),
            jsx('span', { className: 'min-w-0 flex-1 truncate', children: branch || t('branch.none') }),
            jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
          ]
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'start',
        className: 'w-64 p-0',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2 px-2.5 py-1.5 text-[0.625rem] uppercase tracking-wide',
            style: MUTED,
            children: [
              jsx('span', { className: 'flex-1 truncate',
                children: repo ? repo.replace(/\\/g, '/').split('/').filter(Boolean).pop() : t('chip.label') }),
              jsx('span', {
                className: 'truncate normal-case tracking-normal',
                children: loading ? t('branch.loading')
                  : error ? t('branch.failed')
                    : listing && listing.detached ? t('branch.detached')
                      // An unborn repo has no branch yet: say that, never "detached".
                      : (current || (listing ? t('branch.empty') : ''))
              })
            ]
          }),
          error
            ? jsx('div', { className: 'px-2.5 pb-2 text-xs break-words', style: MUTED, children: error })
            : rows.length
              ? jsx('div', { className: 'max-h-72 overflow-auto pb-1', children: rows.map((b) => jsxs(DropdownMenuItem, {
                  onSelect: () => { if (!b.current && !busy) void pick(b.name) },
                  disabled: Boolean(b.current) || busy,
                  'data-gitops': 'branch-row',
                  children: [
                    jsx(Codicon, { name: b.current ? 'check' : 'git-branch', size: '0.75rem' }),
                    jsx('span', { className: 'flex-1 truncate', children: b.name }),
                    b.gone
                      ? jsx('span', { className: 'shrink-0 text-[0.625rem]', style: MUTED, children: t('branch.gone') })
                      : (b.ahead || b.behind)
                        ? jsx('span', {
                            className: 'shrink-0 font-mono text-[0.625rem]',
                            style: MUTED,
                            children: (b.ahead ? `↑${b.ahead}` : '') + (b.behind ? `↓${b.behind}` : '')
                          })
                        : null
                  ]
                }, b.name))
              })
              : jsx('div', {
                  className: 'px-2.5 pb-2 text-xs',
                  style: MUTED,
                  children: loading ? t('branch.loading') : t('branch.empty')
                })
        ]
      })
    ]
  })
}

// The pane's REMOTE-branch switcher, right under the local one: the row quotes the checked-out
// branch's upstream (or 「无上游」) and one click opens the repo's remote-tracking branches.
// The list is fetched when the menu OPENS (never by a timer) and a pick posts the remote ref
// through the backend: a local branch of the same name is switched to AS IT IS, otherwise a
// local tracking branch is created from the remote ref — the reply's `created` says which.
// Same lifecycle as BranchMenu: one switch in flight, newest open wins, a dead pane stays mute.
function RemoteBranchMenu({ repo, cwd, upstream, disabled, onSwitched, onBusy }) {
  const t = usePluginI18n(ID)
  const [open, setOpen] = useState(false)
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [switching, setSwitching] = useState(false)
  const seq = useRef(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true

    return () => { alive.current = false }
  }, [])
  const busy = Boolean(disabled) || switching

  const load = useCallback(async () => {
    if (!repo) return
    const mine = ++seq.current
    setLoading(true)
    setError('')
    setListing(null)
    try {
      const data = await api(`/remote-branches?repo=${enc(repo)}&cwd=${enc(cwd || repo)}`)
      if (!alive.current || mine !== seq.current) return
      setListing(data)
    } catch (err) {
      if (!alive.current || mine !== seq.current) return
      setError(err.message)
    } finally {
      if (alive.current && mine === seq.current) setLoading(false)
    }
  }, [repo, cwd])

  const pick = useCallback(async (name) => {
    if (!repo || !name || busy || onBusy?.(true) === false) return
    setSwitching(true)
    try {
      const data = await api('/remote-branch', { repo, remote_branch: name, cwd: cwd || repo })
      if (!alive.current) return
      setOpen(false)
      notifyGit({
        kind: 'success',
        message: data.created
          ? t('branch.remote.created', data.branch, data.remote)
          : t('branch.remote.switched', data.branch)
      })
      await onSwitched(data)
    } catch (err) {
      if (!alive.current) return
      notifyGit({ kind: 'error', message: t('branch.remote.switchFailed', err.message) })
    } finally {
      if (alive.current) setSwitching(false)
      if (onBusy) onBusy(false)
    }
  }, [repo, cwd, busy, t, onSwitched, onBusy])

  const rows = listing ? listing.branches : []
  const current = listing && listing.current

  return jsxs(DropdownMenu, {
    open,
    onOpenChange: (next) => {
      if (next && (busy || !repo)) return
      setOpen(next)
      if (next) void load()
    },
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs('button', {
          type: 'button',
          disabled: busy || !repo,
          title: t('remote.branchOnly'),
          'data-gitops': 'remote-branch-menu',
          className: 'flex w-full shrink-0 items-center gap-1 rounded border px-1.5 py-1 text-left text-xs'
            + ' hover:bg-(--ui-row-hover-background) disabled:opacity-40',
          style: { ...STROKE, color: 'var(--ui-text-primary)' },
          children: [
            jsx(Codicon, { name: 'cloud', size: '0.8rem' }),
            jsx('span', { className: 'min-w-0 flex-1 truncate',
              children: upstream || t('branch.remote.none') }),
            jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
          ]
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'start',
        className: 'w-64 p-0',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2 px-2.5 py-1.5 text-[0.625rem] uppercase tracking-wide',
            style: MUTED,
            children: [
              jsx('span', { className: 'flex-1 truncate',
                children: repo ? repo.replace(/\\/g, '/').split('/').filter(Boolean).pop() : t('chip.label') }),
              jsx('span', {
                className: 'truncate normal-case tracking-normal',
                children: loading ? t('branch.remote.loading')
                  : error ? t('branch.failed')
                    : (current || (listing ? t('branch.remote.empty') : ''))
              })
            ]
          }),
          error
            ? jsx('div', { className: 'px-2.5 pb-2 text-xs break-words', style: MUTED, children: error })
            : rows.length
              ? jsx('div', { className: 'max-h-72 overflow-auto pb-1', children: rows.map((b) => jsxs(DropdownMenuItem, {
                  onSelect: () => { if (!b.current && !busy) void pick(b.name) },
                  disabled: Boolean(b.current) || busy,
                  'data-gitops': 'remote-branch-row',
                  children: [
                    jsx(Codicon, { name: b.current ? 'check' : 'cloud', size: '0.75rem' }),
                    jsx('span', { className: 'flex-1 truncate', children: b.name }),
                    b.local
                      ? jsx('span', { className: 'shrink-0 text-[0.625rem]', style: MUTED,
                          children: t('branch.remote.local') })
                      : null,
                    b.local && (b.ahead || b.behind)
                      ? jsx('span', {
                          className: 'shrink-0 font-mono text-[0.625rem]',
                          style: MUTED,
                          children: (b.ahead ? `↑${b.ahead}` : '') + (b.behind ? `↓${b.behind}` : '')
                        })
                      : null
                  ]
                }, b.name))
              })
              : jsx('div', {
                  className: 'px-2.5 pb-2 text-xs',
                  style: MUTED,
                  children: loading ? t('branch.remote.loading') : t('branch.remote.empty')
                })
        ]
      })
    ]
  })
}

// The branch's remote — ONE choice, and it writes git's own config: branch.<name>.pushRemote
// plus the upstream (<remote>/<branch>), so push and pull both go there and the pane, the CLI
// and TortoiseGit agree. Quotes the remote a push resolves to (or 「无远端」); a row carries a
// tag when push and pull disagree — the pushDefault-vs-upstream shape that made a push land
// somewhere the pane never named. Read on repo change and again on open, never by a timer:
// one switch in flight, newest load wins, a dead pane stays mute.
function RemoteMenu({ repo, cwd, disabled, onChanged, onBusy }) {
  const t = usePluginI18n(ID)
  const [open, setOpen] = useState(false)
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [switching, setSwitching] = useState(false)
  const seq = useRef(0)
  const alive = useRef(true)
  const busy = Boolean(disabled) || switching

  const load = useCallback(async () => {
    if (!repo) return
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const data = await api(`/remotes?repo=${enc(repo)}&cwd=${enc(cwd || repo)}`)
      if (!alive.current || mine !== seq.current) return
      setListing(data)
    } catch (err) {
      if (!alive.current || mine !== seq.current) return
      setError(err.message)
    } finally {
      if (alive.current && mine === seq.current) setLoading(false)
    }
  }, [repo, cwd])

  // The newest load: a pick's POST can resolve after the repo changed, and calling the
  // closure that pick captured would fetch the OLD repo under a fresh seq token, letting
  // its answer overwrite the new repo's listing.
  const loadRef = useRef(load)
  useEffect(() => { loadRef.current = load }, [load])

  useEffect(() => {
    alive.current = true
    if (repo) {
      setListing(null)
      void load()
    } else {
      // Bump the token too: a response that belonged to the previous repo must not land here.
      seq.current += 1
      setListing(null)
      setError('')
      setLoading(false)
    }
    return () => { alive.current = false }
  }, [repo, cwd, load])

  const pick = useCallback(async (name) => {
    if (!repo || !name || busy || onBusy?.(true) === false) return
    setSwitching(true)
    try {
      const data = await api('/remote', { repo, remote: name, cwd: cwd || repo })
      if (!alive.current) return
      setOpen(false)
      notifyGit({ kind: 'success', message: t('remote.switched', data.remote) })
      await onChanged(data)
      if (alive.current) void loadRef.current()
    } catch (err) {
      if (!alive.current) return
      notifyGit({ kind: 'error', message: t('remote.switchFailed', err.message) })
    } finally {
      if (alive.current) setSwitching(false)
      if (onBusy) onBusy(false)
    }
  }, [repo, cwd, busy, t, onChanged, onBusy])

  const active = (listing && listing.active) || { push: '', pull: '' }
  const rows = listing ? listing.remotes : []
  const label = active.push || active.pull
  const mismatch = Boolean(active.push && active.pull && active.push !== active.pull)
  const isCurrent = (row) => active.push === row.name && active.pull === row.name

  return jsxs(DropdownMenu, {
    open,
    onOpenChange: (next) => {
      if (next && (busy || !repo)) return
      setOpen(next)
      if (next) void load()
    },
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs('button', {
          type: 'button',
          disabled: busy || !repo,
          title: t('remote.menu'),
          'data-gitops': 'remote-menu',
          className: 'flex w-full shrink-0 items-center gap-1 rounded border px-1.5 py-1 text-left text-xs'
            + ' hover:bg-(--ui-row-hover-background) disabled:opacity-40',
          style: { ...STROKE, color: 'var(--ui-text-primary)' },
          children: [
            jsx(Codicon, { name: 'remote', size: '0.8rem' }),
            jsx('span', { className: 'min-w-0 flex-1 truncate',
              children: loading ? t('remote.loading') : (label || t('remote.none')) }),
            jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
          ]
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'start',
        className: 'w-64 p-0',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2 px-2.5 py-1.5 text-[0.625rem] uppercase tracking-wide',
            style: MUTED,
            children: [
              jsx('span', { className: 'flex-1 truncate',
                children: repo ? repo.replace(/\\/g, '/').split('/').filter(Boolean).pop() : t('chip.label') }),
              jsx('span', {
                className: 'truncate normal-case tracking-normal',
                children: loading ? t('remote.loading')
                  : error ? t('branch.failed') : mismatch ? t('remote.mismatch') : ''
              })
            ]
          }),
          error
            ? jsx('div', { className: 'px-2.5 pb-2 text-xs break-words', style: MUTED, children: error })
            : rows.length
              ? jsx('div', { className: 'max-h-72 overflow-auto pb-1', children: rows.map((row) => jsxs(DropdownMenuItem, {
                  onSelect: () => { if (!isCurrent(row) && !busy) void pick(row.name) },
                  disabled: busy || isCurrent(row),
                  'data-gitops': 'remote-row',
                  children: [
                    jsx(Codicon, { name: active.push === row.name ? 'check' : 'cloud', size: '0.75rem' }),
                    jsx('span', { className: 'flex-1 truncate', children: row.name }),
                    mismatch && (row.push || row.pull)
                      ? jsx('span', { className: 'shrink-0 text-[0.625rem]', style: MUTED,
                          children: row.push ? t('remote.push') : t('remote.pull') })
                      : null
                  ]
                }, row.name))
              })
              : jsx('div', {
                  className: 'px-2.5 pb-2 text-xs',
                  style: MUTED,
                  children: loading ? t('remote.loading') : t('remote.empty')
                })
        ]
      })
    ]
  })
}

// Notifications are best effort. A host error after a successful commit
// must not turn it into a failure or interrupt the following push.
async function notifyGit(notification) {
  try {
    await host.notify?.(notification)
  } catch (err) {
    console.warn('[git-ops] notification unavailable', err?.message)
  }
}

function GitPane() {
  const t = usePluginI18n(ID)
  const prefs = useValue($prefs)
  const suffixes = useMemo(() => parseSuffixes(prefs.ignoreSuffixes), [prefs.ignoreSuffixes])
  // Which rows hand the file to the OS default app (the browser) instead of the editor.
  // Derived from the saved setting, so a suffix saved in Settings reaches both lists; the
  // toggle off empties the list — one code path serves both states, and the user's own
  // suffix text survives a flip instead of being overwritten with ''.
  const browserSuffixes = useMemo(
    () => (prefs.browserOpen ? parseSuffixes(prefs.browserSuffixes) : []),
    [prefs.browserOpen, prefs.browserSuffixes]
  )
  const pollMs = Math.min(POLL_MAX_S, Math.max(POLL_MIN_S, prefs.pollSeconds)) * 1000
  // A keep-alive pane stays MOUNTED while hidden (another tab in its group, a collapsed side
  // column), so the poll must gate on THIS pane's visibility, not only on the window's. An
  // older host has no paneVisibility door: the chip's atom is then false, which means "cannot
  // tell", never "hidden" — gating on it would switch every poll off for good.
  const paneVisible = useValue(PANE_VISIBLE) || typeof host.paneVisibility !== 'function'

  const cwd = useValue(host.state.cwd)
  // Sessions switch within one workspace without moving cwd, and host.state.cwd tracks the
  // primary chat — so resolve the FOCUSED chat's own cwd over RPC and fall back to cwd.
  const sessionId = useValue(host.state.focusedSessionId)
  const storedSessionId = useValue(host.state.focusedStoredSessionId)
  const sessionKey = sessionId || storedSessionId || ''
  const cwdCache = useRef(new Map())
  // 项目下拉：/projects 的项目表 + 后端判定的 `base` 所属项目（projectOwner）；
  // manual 是手选项目 {id, name, path}（null = 跟随对话），切对话由 mount effect 清空。
  const [projects, setProjects] = useState([])
  const [projectOwner, setProjectOwner] = useState('')
  const [manual, setManual] = useState(null)
  const lastSession = useRef(sessionKey)
  const [repos, setRepos] = useState([])
  const [repo, setRepo] = useState('')
  const [status, setStatus] = useState(null)
  const [picked, setPicked] = useState([])
  const [message, setMessage] = useState('')
  const [mutation, setBusy] = useState('')
  const [scanning, setScanning] = useState(false)
  const busy = scanning ? 'scan' : mutation
  const [diff, setDiff] = useState(null)
  const [discardRequest, setDiscardRequest] = useState(null)
  const diffSeq = useRef(0)
  // Which commit action the split button runs. Deliberately NOT persisted: every mount starts
  // on the everyday pair, and a one-off pick must not rewrite how the next session ships work.
  const [shipDefault, setShipDefault] = useState('commitPush')
  // File search: list fetched once per repo, filtered in the client.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchSuffix, setSearchSuffix] = useState('')
  // Debounced copies feed the flat file-list filter, so typing doesn't rescan a huge
  // (e.g. Unity) tree on every keystroke; the inputs still reflect keystrokes instantly.
  const [debTerm, setDebTerm] = useState('')
  const [debSuffix, setDebSuffix] = useState('')
  useEffect(() => {
    if (searchTerm === debTerm && searchSuffix === debSuffix) return
    const apply = () => { setDebTerm(searchTerm); setDebSuffix(searchSuffix) }
    if (!searchTerm && !searchSuffix) apply()
    else return scopedTimeout(apply, SEARCH_DEBOUNCE_MS)
  }, [searchTerm, searchSuffix, debTerm, debSuffix])
  const [fileList, setFileList] = useState([])
  const [fileBusy, setFileBusy] = useState(false)
  // Workspace of the focused chat (falls back to the window cwd) — what the pane acts on.
  // An explicitly detached chat must not inherit the last chat's cwd.
  const [workspace, setWorkspace] = useState(null)
  const base = workspace ?? cwd
  // Why the last status probe failed — a repo git cannot read must never render as clean.
  const [statusError, setStatusError] = useState('')
  // Operation log: one group per mutation, newest first. `log` on the answer is the
  // backend's own trace of the git calls it ran — the drawer never invents a line.
  const [logGroups, setLogGroups] = useState([])
  const [logOpen, setLogOpen] = useState(true)
  const logSeq = useRef(0)
  // The last change this pane heard about: an agent-side tool call (ctx.onEvent) or one of
  // this pane's own mutations below. Read by the status refresh and the file index alike.
  const change = useValue($gitChange)

  const toast = useCallback((text, kind = 'info') => {
    notifyGit({ kind, message: text })
  }, [])

  // One group per mutation. A pull's submodule verdict rides along as a note — which were
  // skipped on their branch, which still need attention: the structured half of what the
  // raw trace shows only as command output.
  const recordLog = useCallback((kind, repoPath, data, error) => {
    const steps = (data && Array.isArray(data.log)) ? data.log : []
    if (!steps.length && !error) return
    // pull answers a verdict object (count / on_branch / needs_attention); commit and push
    // answer a LIST of inner commits/pushes — reading that as the verdict printed 0 个.
    const sm = data && data.submodules && !Array.isArray(data.submodules) ? data.submodules : null
    logSeq.current += 1
    const group = {
      id: logSeq.current,
      kind,
      repo: repoPath || '',
      at: Date.now(),
      error: error || '',
      steps,
      note: sm
        ? t('log.submodules', sm.count || 0, (sm.on_branch || []).length,
            (sm.needs_attention || []).length)
        : ''
    }
    setLogGroups((prev) => [group, ...prev].slice(0, LOG_MAX))
    // A failed call is exactly the one worth opening the drawer for.
    if (error) setLogOpen(true)
  }, [t])

  // The poll defers to an explicit read in progress. 'refreshedAt' is only
  // for suppressing the pane's own mutation broadcasts, never an agent update.
  const lastRead = useRef(0)
  const refreshedAt = useRef(0)
  // A click arriving after a mutation started (a menu opened before its rows went disabled,
  // a stale closure) must not fire a second mutation: the rendered `disabled` can lag.
  // `blockedRef` is the in-flight latch: run() sets it and releases it in its own finally
  // (inside an awaited sequence like commitAndPush's runs React has not re-rendered between
  // one run finishing and the next starting). `pendingRef` mirrors an unfinished rebase /
  // merge / cherry-pick in the status: it refuses every mutation EXCEPT the operation's own
  // continue/abort, which is the only way out of that state.
  const blockedRef = useRef(false)
  const pendingRef = useRef(false)
  const selectionRef = useRef(null)
  // The last status this pane actually DREW (`sig`). A poll that comes back identical
  // would repaint the same rows, so the state updates are skipped and only the poll
  // cadence reads the answer; any change — a rename, a mode flip, an upstream move —
  // changes the hash and lands as usual.
  const lastSig = useRef('')
  const firstStatus = useRef(true)
  // Newest-first ownership of what the pane draws: `scan` and `refresh` capture the
  // sequence they started under and drop their answer when a newer one took over (a chat
  // switched away from while a big tree was still walking, then switched back or on).
  const scanSeq = useRef(0)
  const repoRef = useRef('')
  const refreshSeq = useRef(0)
  const selectionSeq = useRef(0)
  const selectRepo = useCallback((path) => {
    if (repoRef.current === path) return
    selectionSeq.current += 1
    repoRef.current = path
    lastSig.current = ''
    firstStatus.current = true
    refreshedAt.current = 0
    diffSeq.current += 1
    setDiff(null)
    setDiscardRequest(null)
    setMessage('')
    setStatus(null)
    setStatusError('')
    setPicked([])
    setRepo(path)
    $paneStatus.set(null)
  }, [])

  const refresh = useCallback(async (target, at, resetPicked = false, token = null, preloaded = null) => {
    if (!target) return null
    // A late callback from another repo must not even claim the next token.
    const current = () => normPath(target) === normPath(repoRef.current)
      && (token === null || token === scanSeq.current)
    if (!current()) return undefined
    const mine = ++refreshSeq.current
    const owns = () => mine === refreshSeq.current && current()
    lastRead.current = Date.now()
    try {
      // Only the selected repo has a complete snapshot to reuse. Never send
      // the legacy JSON fallback (which can include thousands of filenames).
      const known = !resetPicked && !firstStatus.current && lastSig.current
      const hint = known && known.length <= 128 && !known.startsWith('[') ? `&known_sig=${enc(known)}` : ''
      const st = preloaded || await api(`/status?repo=${enc(target)}&cwd=${enc(at || target)}${hint}`)
      if (!owns()) return undefined
      const sig = statusSig(st)
      const selectAll = resetPicked || firstStatus.current
      if (!selectAll && sig === lastSig.current) return st
      firstStatus.current = false
      lastSig.current = sig
      setStatus(st)
      setStatusError('')
      // The status-bar chip quotes THIS answer, and only while this pane is on screen.
      $paneStatus.set({ branch: st.branch || '', dirty: st.files.length })
      // The repo row carries its own copy of branch/ahead/behind/dirty (scan builds it); a
      // commit or push changes them without a re-scan, so fold the fresh status back in.
      setRepos((prev) => prev.map((r) => (normPath(r.path) === normPath(st.path)
        ? foldRow(r, st)
        : r)))
      const keep = new Set(st.files.map((f) => f.path))
      // A Set, not `paths.includes(p)` inside the filter: that was O(files × picked) every
      // refresh, which a repo with thousands of dirty files felt on each poll.
      setPicked((prev) => (selectAll ? [...keep] : prev.filter((p) => keep.has(p))))
      return st
    } catch (err) {
      if (!owns()) return undefined
      lastSig.current = ''
      setStatus(null)
      setStatusError(err.message)
      setRepos((prev) => prev.map((r) => normPath(r.path) === normPath(target)
        ? { ...r, pending: false, error: err.message } : r))
      $paneStatus.set(null)
      console.warn('[git-ops] status', err.message)
      return null
    } finally {
      if (owns()) lastRead.current = Date.now()
    }
  }, [])

  // A change reported for a repo OTHER than the one on screen still moves that repo's own
  // row (branch / ahead / behind / dirty): one status call keeps the list honest, where
  // before the row stayed stale until the next manual refresh.
  const rowReads = useRef(new Map())
  const refreshRow = useCallback(async (path, seq = scanSeq.current) => {
    const key = normPath(path)
    if (!key || seq !== scanSeq.current || key === normPath(repoRef.current)) return
    const read = Symbol()
    rowReads.current.set(key, read)
    const owns = () => rowReads.current.get(key) === read && seq === scanSeq.current
      && key !== normPath(repoRef.current)
    try {
      // Sibling rows only need counts. Older backends ignore this hint and
      // foldRow still understands their full file lists.
      const st = await api(`/status?repo=${enc(path)}&cwd=${enc(path)}&summary=1`)
      if (!owns()) return
      setRepos((prev) => prev.map((r) => (normPath(r.path) === normPath(st.path)
        ? foldRow(r, st)
        : r)))
    } catch (err) {
      if (!owns()) return
      // A pending row that cannot be read says so instead of sitting on "…" forever.
      setRepos((prev) => prev.map((r) => (normPath(r.path) === normPath(path)
        ? { ...r, pending: false, error: err.message }
        : r)))
      console.warn('[git-ops] row status', err.message)
    } finally {
      if (rowReads.current.get(key) === read) rowReads.current.delete(key)
    }
  }, [])

  // /repos?probe=0 paints the list without a git spawn per repo; each pending row then asks
  // for its own status, four at a time so a big tree does not spawn the whole fleet at once.
  const probeRows = useCallback((rows) => {
    const seq = scanSeq.current
    const queue = rows.filter((r) => r && r.pending)
    if (!queue.length) return
    let next = 0
    const worker = async () => {
      while (next < queue.length) {
        if (seq !== scanSeq.current) return
        const row = queue[next++]
        await refreshRow(row.path, seq)
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker))
  }, [refreshRow])

  // The workspace IS the root: no editing, and a workspace switch re-scans and re-selects.
  // `fresh` is the manual-refresh door: the backend memoises its directory walk for 30s
  // (that is what keeps a short-name resolve cheap), so the 刷新 button asks for a real
  // walk — a repo created since the last scan must not stay invisible. `probe=0` makes the
  // walk answer from disk alone: the list paints at once and its rows read their own status.
  const scan = useCallback(async (root, fresh = false) => {
    const target = (root || '').trim()
    if (!target) return
    // Only the newest scan may write the pane: the /repos walk of the chat you already
    // switched away from can answer second (a big tree takes seconds), and used to repaint
    // the PREVIOUS project's repo list and selection under the new chat — the poll then
    // followed that stale repo until the next switch.
    const seq = ++scanSeq.current
    refreshSeq.current += 1
    setScanning(true)
    try {
      const at = enc(target)
      const depth = clampInt(prefs.scanDepth, DEPTH_MIN, DEPTH_MAX, PREF_DEFAULTS.scanDepth)
      const data = await api(`/repos?roots=${at}&cwd=${at}&depth=${depth}${fresh ? '&fresh=1' : ''}&probe=0`)
      if (seq !== scanSeq.current) return
      let found = data.repos
      let preloaded = null
      let fallbackError = ''
      if (!found.length) {
        // Workspace is a plain subdirectory: ask which repo owns it.
        try {
          const st = await api(`/status?repo=${at}&cwd=${at}`)
          if (seq !== scanSeq.current) return
          preloaded = st
          found = [{ path: st.path, kind: 'main', parent: '', branch: st.branch,
            upstream: st.upstream, ahead: st.ahead, behind: st.behind, dirty: st.files.length }]
        } catch (err) {
          if (seq !== scanSeq.current) return
          found = []
          fallbackError = (err && err.message) || String(err)
        }
      }
      setRepos(found)
      const ownerKey = longestPath(found.map((r) => r.path), target)
      const owner = ownerKey ? found.find((r) => normPath(r.path) === ownerKey) : null
      // Refreshing an inventory keeps the active submodule, draft and
      // deliberate partial selection. Only a genuinely new repo starts all-on.
      const previous = fresh && found.find((r) => normPath(r.path) === normPath(repoRef.current))
      const pick = previous || owner || found.find((r) => r.kind === 'main') || found[0]
      selectRepo(pick ? pick.path : '')
      if (pick) {
        lastSig.current = '' // /repos rebuilt even an unchanged repo's row as pending
        await refresh(pick.path, target, !previous, seq, preloaded)
        if (seq === scanSeq.current) {
          // The pane's own repo is read above; every other row fills in behind the list.
          const rest = found.filter((r) => r.pending && normPath(r.path) !== normPath(pick.path))
          if (rest.length) probeRows(rest)
        }
      } else {
        // No repo answered: clear what the previous project painted, or a stale file list
        // and the chip's old branch outlive the workspace this pane is now on.
        setStatus(null)
        setStatusError(fallbackError)
        setPicked([])
        $paneStatus.set(null)
      }
    } catch (err) {
      if (seq === scanSeq.current) {
        selectRepo('')
        setRepos([])
        setStatus(null)
        setStatusError((err && err.message) || String(err))
        setPicked([])
        $paneStatus.set(null)
        console.warn('[git-ops] scan', err.message)
      }
    } finally {
      if (seq === scanSeq.current) setScanning(false)
    }
  }, [prefs.scanDepth, refresh, probeRows, selectRepo])

  // Hermes projects (name + folders) for the picker — read when the workspace moves and each
  // time the menu opens, so a project created elsewhere appears without a pane reload. The
  // workspace read also asks which live project owns it; the menu-open read skips that.
  // The newest request owns the answer: a slow reply for the workspace you just left must
  // not overwrite the project the pane has already followed to.
  const projectsSeq = useRef(0)
  // The menu-opening list read (no `at`) must not cancel an in-flight owner read for the
  // workspace — it bumps only the LIST seq, so the owner answer still lands.
  const ownerSeq = useRef(0)
  const loadProjects = useCallback(async (at) => {
    const seq = ++projectsSeq.current
    const oseq = at !== undefined ? ++ownerSeq.current : 0
    try {
      const data = await api(at ? `/projects?path=${enc(at)}` : '/projects')
      if (seq === projectsSeq.current) setProjects(data.projects)
      if (at !== undefined && oseq === ownerSeq.current) setProjectOwner(data.active_id || '')
    } catch (err) {
      console.warn('[git-ops] projects', err.message)
    }
  }, [])
  useEffect(() => { void loadProjects(base) }, [loadProjects, base])

  // 手选项目只改本面板作用的目录，不动对话本身的 workspace（切对话的清空见 mount effect）。
  const pickProject = useCallback((project) => {
    setManual(project && project.path ? { id: project.id, name: project.name, path: project.path } : null)
  }, [])

  // The workspace this pane has already loaded. A ref, not `repos.length`: switching workspace
  // clears `repos` and moves `base` in the same commit, so a guard on either re-ran this effect
  // for the tree it had just started scanning — a second /repos round plus its /status.
  const loadedFor = useRef('')
  useEffect(() => {
    let cancelled = false
    void (async () => {
      // 切对话即放弃手选项目，重新跟随这次对话的 workspace（setManual 触发本 effect 再跑）。
      if (lastSession.current !== sessionKey) {
        lastSession.current = sessionKey
        if (manual) {
          setManual(null)
          return
        }
      }
      let target = cwd
      if (manual) target = manual.path
      else if (sessionKey) {
        const cached = cwdCache.current.get(sessionKey)
        // The cached path is an answer only while it still IS the live workspace. A chat
        // whose folder moved (a workspace pick, the agent relocating) carries a new `cwd`;
        // an old cache entry used to outrank it and pinned the pane to the previous project.
        if (cached && cached === cwd) target = cached
        else if (sessionId) {
          try {
            const info = await host.request('session.info', { session_id: sessionId })
            if (info && typeof info.cwd === 'string') {
              if (info.cwd) {
                cwdCache.current.set(sessionKey, info.cwd)
                target = info.cwd
              } else {
                // A session with no workspace (detached): core leaves the previous chat's
                // path in `cwd` on this switch, so that empty answer must clear the pane
                // instead of keeping the project the user just left.
                cwdCache.current.delete(sessionKey)
                target = ''
              }
            }
          } catch (err) {
            console.warn('[git-ops] session.info', err && err.message)
          }
        }
      }
      if (cancelled) return
      // Same project (same resolved cwd) as already shown: keep the pane's data, the draft
      // commit message included — switching between sessions in one workspace must not
      // force a re-scan.
      if (target === loadedFor.current) {
        setWorkspace(target)
        return
      }
      loadedFor.current = target
      // Nothing an earlier project/chat requested may paint after this point: the bumped
      // refresh token drops in-flight /status answers, and clearing the listing + search
      // box drops the previous repo's paths and query that used to stay on screen.
      refreshSeq.current += 1
      // A detached chat starts no successor scan, so explicitly retire the old one.
      scanSeq.current += 1
      setScanning(false)
      selectRepo('')
      setRepos([])
      setFileList([])
      setSearchOpen(false)
      setSearchTerm('')
      setSearchSuffix('')
      setWorkspace(target || '')
      if (target) await scan(target)
    })()
    return () => { cancelled = true }
  }, [cwd, sessionKey, sessionId, scan, manual, selectRepo])

  const filesSeq = useRef(0)
  // A repo switch (row click / scan / workspace move) drops the previous listing and any
  // answer still on its way; the search panel is keyed by repo, so its own scroll/fold
  // state resets with it too.
  useEffect(() => {
    filesSeq.current += 1
    setFileBusy(false)
    setFileList([])
  }, [repo])
  const loadFiles = useCallback(async (target, sig) => {
    if (!target) return
    const key = cacheKey(target, suffixes)
    const mine = ++filesSeq.current
    const cached = fileCache.get(key)
    if (cached && cached.sig === sig && Date.now() - cached.at < FILE_CACHE_TTL_MS) { setFileList(cached.files); setFileBusy(false); return }
    setFileBusy(true)
    try {
      const paths = await readFiles(key, target, base, suffixes, sig)
      if (mine === filesSeq.current && paths) setFileList(paths)
    } catch (err) {
      if (mine !== filesSeq.current) return
      toast(t('toast.filesFailed', err.message), 'error')
      setFileList([])
    } finally {
      if (mine === filesSeq.current) setFileBusy(false)
    }
  }, [base, suffixes, t, toast])

  // A manual refresh must also replace an open search listing. Keep the
  // current list visible during the read, then swap it in one render.
  const [indexRevision, setIndexRevision] = useState(0)
  const reloadIndex = useCallback(() => {
    if (!repo) return
    invalidateFiles(repo)
    setIndexRevision((n) => n + 1)
  }, [repo])
  useEffect(() => {
    // Wait for the selected repo's status. A poll can discover a new path
    // without a plugin event, even while the listing is inside its TTL.
    if (!searchOpen || !repo || !paneVisible || busy || (!status && !statusError)) return
    void loadFiles(repo, lastSig.current)
  }, [searchOpen, repo, loadFiles, status, statusError, busy, paneVisible, indexRevision])

  // The agent commits in the same repo from its own tool calls; without a poll the pane
  // would keep showing a stale file list until the user hit 刷新.
  // Chain the poll (no overlapping status calls), back off while nothing changes, and pause
  // while the panel isn't on screen — a fixed setInterval fired a git status every few
  // seconds on a clean repo behind a hidden pane. "On screen" is the PANE's own visibility
  // first: a keep-alive pane stays mounted behind another tab with the window visible, and
  // only this gate stops it spawning git for a pane nobody can see. Every timer here is
  // ctx-scoped, so a plugin reload can never leave a second poller running.
  useEffect(() => {
    if (!repo || busy || !paneVisible) return undefined
    let cancelled = false
    let cancelTimer = null
    let lastPolledSig = ''
    let delay = pollMs
    const schedule = (fn, ms) => {
      if (cancelTimer) cancelTimer()
      cancelTimer = scopedTimeout(fn, ms)
    }
    const tick = async () => {
      if (cancelled) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        schedule(tick, pollMs)
        return
      }
      // A mutation just refreshed this repo; a read inside that window answers the same
      // question, so wait out the current backoff instead of paying for it twice.
      if (Date.now() - Math.max(lastRead.current, refreshedAt.current) < SELF_REFRESH_MS) {
        schedule(tick, delay)
        return
      }
      const st = await refresh(repo, base)
      // A superseded answer (a newer refresh owns it, or the repo moved on) is NOT a failed
      // read: keep the current cadence instead of backing off as if git had failed.
      if (st === undefined) {
        if (!cancelled) schedule(tick, delay)
        return
      }
      // The backend's `sig` collapses thousands of paths to one comparison: an agent commit
      // flips head and resets the cadence, a no-op poll doubles the gap. Using the hash (not
      // head + file count) means a rename or a mode flip — same count, same head — also
      // resets it instead of backing the pane off to a minute of stale rows.
      // A FAILED read backs off like an unchanged one: resetting delay to pollMs on every
      // failure turned an unreadable repo (or a removed directory) into a fixed 2s spawn loop.
      const sig = st ? statusSig(st) : ''
      if (st && sig !== lastPolledSig) { delay = pollMs; lastPolledSig = sig }
      else delay = Math.min(delay * 2, pollMs * 12)
      if (!cancelled) schedule(tick, delay)
    }
    void tick()
    return () => { cancelled = true; if (cancelTimer) cancelTimer() }
  }, [repo, base, busy, pollMs, refresh, paneVisible])

  // Invalidate at publication. Wait for status before loading the new index
  // so an external change doesn't trigger a read for each of two signatures.
  const seenChange = useRef(change.seq)
  useEffect(() => {
    if (change.seq === seenChange.current) return
    seenChange.current = change.seq
    if (!repo || !paneVisible) return
    if (change.repo && normPath(change.repo) !== normPath(repo)) {
      if (repos.some((r) => normPath(r.path) === normPath(change.repo))) void refreshRow(change.repo)
      return
    }
    if (Date.now() - refreshedAt.current < SELF_REFRESH_MS) {
      setIndexRevision((n) => n + 1)
      return
    }
    void refresh(repo, base).then((st) => {
      // A focus event can invalidate a listing even with unchanged porcelain.
      if (st !== undefined) setIndexRevision((n) => n + 1)
    })
  }, [change.seq, change.repo, repo, repos, base, refresh, refreshRow, paneVisible])

  // The poll backs off to 12x while nothing moves, so work done by ANOTHER program — a
  // terminal `git checkout`, TortoiseGit, an editor — could stay invisible for a minute.
  // Regaining focus (or un-hiding the window) is the door the core itself uses for its
  // coding bar; here it drops the repo's file index and re-probes through the same change
  // edge. Throttled: alt-tabbing must not cost a git call each.
  useEffect(() => {
    if (!repo) return undefined
    let last = 0
    const poke = () => {
      if (!paneVisible || pokingCodingBar) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - last < 2000) return
      last = now
      invalidateFiles(repo)
      const prev = $gitChange.get()
      $gitChange.set({ seq: prev.seq + 1, kind: 'focus', repo })
    }
    document.addEventListener('visibilitychange', poke)
    window.addEventListener('focus', poke)
    return () => {
      document.removeEventListener('visibilitychange', poke)
      window.removeEventListener('focus', poke)
    }
  }, [repo, paneVisible])

  const onPick = useCallback((path, on) => {
    // Avoid the double array copy + Set build on the hot path: an include-guard is enough.
    setPicked((prev) => (on ? (prev.includes(path) ? prev : [...prev, path]) : prev.filter((p) => p !== path)))
  }, [])

  // One dialog, one owner: a second click while the first diff is in flight makes the
  // LATER click win, so a slow answer for the row clicked first can never overwrite it.
  const openDiff = useCallback(async (path, untracked = false) => {
    if (!repo) return
    if (repoRef.current !== repo) return
    const seq = ++diffSeq.current
    setDiff({ path, text: t('diff.loading'), truncated: false })
    try {
      // The porcelain code is already in hand, so the backend never asks git whether the
      // path is untracked — one diff process per click instead of five.
      const d = await api(`/diff?repo=${enc(repo)}&path=${enc(path)}&cwd=${enc(base || repo)}`
        + `&untracked=${untracked ? 'true' : 'false'}`)
      if (seq === diffSeq.current) setDiff({ path: d.path, text: d.diff, truncated: d.truncated })
    } catch (err) {
      if (seq === diffSeq.current) setDiff({ path, text: t('diff.failed', err.message), truncated: false })
    }
  }, [repo, base, t])

  // File-tree row click: the editor only. The tree navigates the work tree (no diff to
  // show for a clean file), and /open takes every path that exists on disk — a tracked
  // file deleted from the work tree is the one failure, and its reason is reported.
  // `/open` is the current editor door (the Settings ▸ Plugins choice: Winc, Visual Studio
  // or VS Code). A backend that has not been restarted since the route rename still serves
  // only `/vscode`, so a 404 retries there instead of failing the click; any other error is
  // the real answer.
  // A page goes to the browser instead — the tree only lists files that exist, and a host
  // without an OS door answers false, so the editor chain still runs as the fallback.
  const openInEditor = useCallback(async (path) => {
    if (!repo) return
    if (isBrowserFile(path, browserSuffixes) && await openWithSystem(repo, path)) return
    let lastError = null
    for (const route of ['/open', '/vscode']) {
      try {
        await api(route, { repo, path, cwd: base || repo, editor: prefs.editor })
        return
      } catch (err) {
        lastError = err
        if (!/^404\b/.test(err.message || '')) break
      }
    }
    toast(t('toast.openFailed', lastError ? lastError.message : 'unknown'), 'error')
  }, [repo, base, browserSuffixes, prefs.editor, t, toast])

  // 打开选中仓库目录：渲染层 OS 门在用户机器上执行，传裸绝对路径由 shell.openPath 用
  // 系统文件管理器打开该目录；没有该门或打开被拒绝时 toast 报出。
  const openRepoFolder = useCallback(async () => {
    if (!repo) return
    if (!await openDirectory(repo)) toast(t('toast.folderFailed', repo), 'error')
  }, [repo, t, toast])

  // Row button: a file whose suffix the settings map to an editor opens in that editor through
  // the backend /open door (a directory never does — it stays the file manager); everything
  // else, and a failed /open, falls back to the OS default handler — a file in its associated
  // app, a directory in the file manager. Same renderer OS door as the repo "open folder"
  // button, so a host without it (or a refused open) reports a toast instead of failing silently.
  const openWithDefault = useCallback(async (path, isDir) => {
    if (!repo) return
    const editor = isDir ? null : openEditorFor(path, prefs.openWith)
    if (editor) {
      try {
        await api('/open', { repo, path, cwd: base || repo, editor })
        return
      } catch (err) {
        console.warn('[git-ops] open with editor failed:', err.message)
      }
    }
    if (!await openWithSystem(repo, path)) toast(t('toast.openWithFailed', path), 'error')
  }, [repo, base, prefs.openWith, t, toast])

  // Row click: the door chosen in Settings ▸ Plugins ▸ Git Ops first (the default is
  // TortoiseGit's own window), then the remaining doors in their fixed order — TortoiseGit
  // → the file in the chosen editor → the in-pane dialog. Any /tgit failure falls through
  // (not installed, a path it refuses, a transient backend error), and a binary has no text
  // diff at all, so the editor is the door that always has the file itself to show.
  // A page goes to the browser first: it renders, and the editor adds nothing there. The one
  // exception is a deleted row (`code` carries a 'D' in its XY pair) — there is no file to hand
  // over, so its deletion diff stays the answer. An untracked row ('??') is known to have no
  // index entry, which is exactly what /tgit probes for: it never enters that chain.
  const openItem = useCallback(async (path, code) => {
    if (!repo || repoRef.current !== repo) return
    const seq = ++diffSeq.current
    if (!isDeletedCode(code) && isBrowserFile(path, browserSuffixes) && await openWithSystem(repo, path)) return
    const untracked = code === '??'
    const chain = new Set([prefs.changeClick, 'tgit', 'editor', 'diff'])
    for (const door of chain) {
      if (seq !== diffSeq.current) return
      if (door === 'tgit' && untracked) continue
      if (door === 'editor' && isDeletedCode(code) && !code.includes('U')) continue
      if (door === 'diff') {
        await openDiff(path, untracked)
        return
      }
      for (const route of door === 'editor' ? ['/open', '/vscode'] : ['/tgit']) {
        try {
          await api(route, { repo, path, cwd: base || repo, editor: prefs.editor })
          return
        } catch (err) {
          console.warn(`[git-ops] ${route} unavailable:`, err.message)
          // /vscode is the legacy alias for /open. Retrying real launch
          // failures there just runs the same editor lookup a second time.
          if (seq !== diffSeq.current || !/^404\b/.test(err.message || '')) break
        }
      }
    }
  }, [repo, base, browserSuffixes, prefs.editor, prefs.changeClick, openDiff])

  // TortoiseGit 仓库级对话框（日志/版本库状态/修订图…）：/tgit-command 在仓库根上启
  // `/command:<name>`。失败只提示，不回退到面板内窗口——这是本地 GUI 而非 git 操作。
  const openTgit = useCallback(async (command) => {
    if (!repo) return
    try {
      await api('/tgit-command', { repo, command, cwd: base || repo })
    } catch (err) {
      toast(t('toast.tgitFailed', err.message), 'error')
    }
  }, [repo, base, t, toast])

  const run = useCallback(async (kind, path, body, describe, notify = false, poke = true) => {
    // Re-read the gate instead of trusting the button that called us: a dropdown item can
    // outlive the render that disabled it, so its `disabled` prop is a stale closure.
    if (blockedRef.current) return null
    if (!repo || repoRef.current !== repo) return null
    // An unfinished rebase/merge refuses every mutation but its own finish (continue/abort).
    if (pendingRef.current && kind !== 'operation') return null
    blockedRef.current = true
    setBusy(kind)
    const mutates = GIT_EVENTS.includes(kind)
    if (mutates) refreshedAt.current = Date.now()
    try {
      const data = await api(path, body)
      recordLog(kind, (body && body.repo) || repo, data, '')
      if (mutates) {
        // A mutation just landed in the working tree: drop the repo's cached file index and
        // raise the same change signal the agent's tool calls do so an open search panel
        // refetches. The window is re-stamped so this frame, the focus poke below and the
        // backend's broadcast all land inside it and the change effect pays for none of
        // them twice.
        invalidateFiles(repo)
        if (repoRef.current === repo) refreshedAt.current = Date.now()
        const prev = $gitChange.get()
        $gitChange.set({ seq: prev.seq + 1, kind, repo })
        // The composer's coding bar needs the poke too: REST emits no tool.complete.
        if (poke) pokeCodingBar()
      }
      if (notify) {
        const remaining = kind === 'discard' && data.still_dirty?.length
        if (remaining) toast(t('toast.incomplete', remaining), 'warning')
        else toast(describe(data), kind === 'discard' && data.skipped?.length ? 'warning' : 'success')
      }
      // Keep every write gated until its new status is known. The first half
      // of commit-and-push defers this read to the push.
      if (mutates && poke) await refresh(repo, body.cwd)
      return data
    } catch (err) {
      recordLog(kind, (body && body.repo) || repo, { log: err.log }, err.message)
      toast(t('toast.failed', err.message), 'error')
      // A refused pull can have started a rebase, and a partial commit can
      // already have moved a submodule. Re-read even without a success event.
      if (mutates && repoRef.current === repo) {
        invalidateFiles(repo)
        const prev = $gitChange.get()
        $gitChange.set({ seq: prev.seq + 1, kind, repo })
        refreshedAt.current = Date.now()
        await refresh(repo, body.cwd)
      }
      return null
    } finally {
      // Release our own latch here, not on the next render: the caller's awaited follow-up
      // (commitAndPush's submodule pushes / parent push) continues as a microtask, before
      // React re-renders from setBusy('') — a render-only reset made run() refuse it.
      blockedRef.current = false
      setBusy('')
    }
  }, [repo, t, toast, recordLog, refresh])

  const generate = useCallback(async () => {
    if (!repo) return
    const mine = selectionSeq.current
    const data = await run('info', '/commit-info', { repo, paths: picked, cwd: base },
      (d) => t('toast.generated', d.header, d.truncated))
    if (data && mine === selectionSeq.current && selectionRef.current.picked === picked) {
      setMessage((draft) => draft === message ? data.message : draft)
    }
  }, [repo, picked, base, run, t, message])

  // poke=false when a push follows immediately: the bar only ever shows the end state, so
  // the commit's probe would be thrown away a moment later by the push's.
  const doCommit = useCallback(async (poke = true) => {
    if (!repo) return null
    const mine = selectionSeq.current
    const committed = await run('commit', '/commit',
      { repo, paths: picked, message: message.trim() ? message : '', cwd: base },
      (d) => t('toast.committed', d.short, d.header), true, poke)
    if (!committed) return null
    if (mine === selectionSeq.current) setMessage((draft) => draft === message ? '' : draft)
    // A selected submodule's work is committed inside itself first, then the parent records its
    // HEAD; report each inner commit so the two-step is visible instead of implied.
    for (const sub of committed.submodules || []) {
      toast(t('toast.submoduleCommitted', sub.path, sub.short, (sub.files || []).length), 'success')
    }
    return committed
  }, [repo, picked, message, base, run, t, toast])

  // Push-only: the same push commit-and-push ends with, for work that is already committed.
  const doPush = useCallback(async () => {
    if (!repo) return null
    return run('push', '/push', { repo, cwd: base },
      (d) => (d.verified ? t('toast.pushed', d.short) : t('toast.pushUnverified', d.short, d.ahead_after)), true)
  }, [repo, base, run, t])

  const commitAndPush = useCallback(async () => {
    const committed = await doCommit(false)
    if (!committed) return
    // Parent push already ships unpublished submodule commits first, then the gitlink.
    const pushed = await doPush()
    // The push's poke never ran: the commit still needs its probe reported.
    if (!pushed) { pokeCodingBar(); toast(t('toast.committedNotPushed'), 'warning') }
  }, [doCommit, doPush, t, toast])

  const doPull = useCallback(async () => {
    if (!repo) return
    await run('pull', '/pull', { repo, cwd: base, submodules: true },
      // A stale tag is not a failure: it rides on the toast instead of blocking the pull.
      (d) => (d.pulled ? t('toast.pulled', d.pulled, d.old, d.new) : t('toast.upToDate'))
        + (d.warning ? ` · ${d.warning}` : ''), true)
  }, [repo, base, run, t])

  // The only mutations a repo mid-operation accepts: finish the rebase/merge, or give up on
  // it. `continue` needs the conflicts resolved and staged — the backend names what is left.
  const finishOperation = useCallback(async (action) => {
    if (!repo) return
    await run('operation', '/operation', { repo, action, cwd: base },
      (d) => t(action === 'abort' ? 'toast.opAborted'
        : action === 'skip' ? 'toast.opSkipped' : 'toast.opContinued',
        t(`operation.${d.operation}`)), true)
  }, [repo, base, run, t])

  const files = (status && status.files) || NO_FILES
  // `/files` is `git ls-files --cached --others`, and --cached still lists a tracked path that
  // was deleted from the work tree, so the search tree would draw a row for a file that is not
  // there. That row honours neither door (the OS door reports the miss as a success), so the
  // tree drops every path this status read reports as deleted.
  const deletedPaths = useMemo(
    () => new Set(files.filter((f) => isDeletedCode(f.code)).map((f) => f.path)),
    [files]
  )
  // One Set for the whole render: every checkbox row and the discard dialog ask "is this
  // path picked?", and `picked.includes()` answers that in O(picked) — O(files × picked)
  // for a single repaint of a repo with hundreds of selected files.
  const pickedSet = useMemo(() => new Set(picked), [picked])
  const repoReady = useMemo(() => {
    const key = normPath(repo)
    return Boolean(repo) && repos.some((r) => normPath(r.path) === key)
  }, [repo, repos])
  // An unfinished rebase/merge owns the repo: the backend refuses commit/push/pull/discard
  // until git_operation finishes it, so the buttons say so instead of failing on click.
  const running = (status && status.operation) || ''
  const pending = BLOCKING_OPERATIONS.includes(running) ? running : ''
  const disabled = !repoReady || !status || Boolean(busy) || Boolean(pending)
  pendingRef.current = Boolean(pending)
  // One porcelain path can appear twice (staged deletion + untracked
  // replacement). Selection, counts and requests all operate on unique paths.
  const filePaths = useMemo(() => [...new Set(files.map((f) => f.path))], [files])
  const allPicked = filePaths.length > 0 && picked.length === filePaths.length
  // Bind this irreversible action to the exact view the user reviewed.
  // A poll that changes status, a selection change or a switch closes it.
  const confirmDiscard = Boolean(!disabled && discardRequest && discardRequest.repo === repo
    && discardRequest.status === status && discardRequest.picked === picked)
  selectionRef.current = { picked, discard: confirmDiscard ? discardRequest : null }
  const protectedCount = confirmDiscard ? picked.filter((path) => path.endsWith('/')).length : 0
  const pickedNew = useMemo(() => {
    if (!confirmDiscard) return 0
    const fresh = new Set()
    for (const f of files) {
      if (pickedSet.has(f.path) && isNewFile(f.code) && !deletedPaths.has(f.path)
        && !f.path.endsWith('/')) fresh.add(f.path)
    }
    return fresh.size
  }, [confirmDiscard, files, pickedSet, deletedPaths])
  const pickedTracked = picked.length - pickedNew - protectedCount
  const doDiscard = async () => {
    if (!confirmDiscard || selectionRef.current.discard !== discardRequest ||
        picked.length <= protectedCount || repoRef.current !== repo) return
    selectionRef.current.discard = null
    setDiscardRequest(null)
    await run('discard', '/discard', { repo, paths: picked, cwd: base },
      (d) => t('toast.discarded', d.discarded.length, (d.skipped || []).length), true)
  }

  // Apply deletions once so counts, tree and filtered rows agree. A staged
  // deletion may have an untracked replacement on disk at the very same path.
  const onDisk = useMemo(() => {
    if (!deletedPaths.size) return fileList
    const replacements = new Set(files.filter((f) => f.code === '??').map((f) => f.path))
    return fileList.filter((path) => !deletedPaths.has(path) || replacements.has(path))
  }, [fileList, deletedPaths, files])
  const term = debTerm.trim().toLowerCase()
  const suffix = debSuffix.trim().replace(/^\*/, '').replace(/^\./, '').toLowerCase()
  const filterActive = Boolean(term || suffix)
  const lowerFiles = useMemo(() => filterActive ? onDisk.map((p) => p.toLowerCase()) : null,
    [onDisk, filterActive])
  const visibleFiles = useMemo(() => {
    if (!lowerFiles) return onDisk
    return onDisk.filter((_, i) => {
      if (term && !lowerFiles[i].includes(term)) return false
      return !suffix || lowerFiles[i].endsWith('.' + suffix)
    })
  }, [onDisk, lowerFiles, term, suffix])

  // 下拉显示的当前项目：手选优先；否则是后端按 Hermes 自己的归属规则判定的 projectOwner。
  const activeProject = useMemo(() => {
    if (manual) return projects.find((p) => p.id === manual.id) || manual
    return projects.find((p) => p.id === projectOwner) || null
  }, [manual, projects, projectOwner])

  // Editing a draft or a search term should not rebuild every workspace row.
  const repoList = useMemo(() => jsx('div', {
    className: 'max-h-32 shrink-0 overflow-auto rounded border',
    style: { ...STROKE, background: 'var(--ui-bg-tertiary)' },
    children: repos.length
      ? repos.map((r) => {
          const active = r.path === repo
          return jsx('button', {
            type: 'button',
            disabled: Boolean(busy) || Boolean(pending),
            'aria-current': active ? 'true' : undefined,
            onClick: () => {
              if (busy || pending) return
              if (active) return
              selectRepo(r.path)
              void refresh(r.path, base, true)
            },
            className: 'gitops-repo-row flex w-full items-center gap-1 px-1.5 py-1 text-left text-xs',
            style: {
              backgroundColor: active ? 'var(--ui-row-active-background)' : undefined,
              borderLeft: `2px solid ${active ? 'var(--ui-accent)' : 'transparent'}`,
              color: 'var(--ui-text-primary)',
              fontWeight: active ? 500 : 400
            },
            title: r.error || r.path,
            children: [
              jsx('span', { className: 'truncate', children: `${r.kind === 'submodule' ? '↳ ' : ''}${r.path.split('/').pop()}` }),
              jsx('span', { className: 'ml-auto shrink-0', style: MUTED,
                children: r.pending ? '…' : r.error ? t('git.unreadable')
                  : `${r.branch} ↑${r.ahead ?? '?'} ↓${r.behind ?? '?'}${r.dirty ? ` *${r.dirty}` : ''}` })
            ]
          }, r.path)
        })
      : jsx('div', { className: 'px-1.5 py-1 text-xs', style: MUTED, children: t('git.noRepo') })
  }), [repos, repo, busy, pending, selectRepo, refresh, base, t])

  const onBranchBusy = (on) => {
    if (on && (disabled || blockedRef.current || pendingRef.current || repoRef.current !== repo)) return false
    blockedRef.current = on
    setBusy(on ? 'branch' : '')
    return true
  }
  const afterBranchChange = () => {
    if (!repo || repoRef.current !== repo) return
    reloadIndex()
    refreshedAt.current = Date.now()
    pokeCodingBar()
    return refresh(repo, base)
  }

  return jsxs('div', {
    className: 'flex h-full flex-col gap-2 overflow-x-hidden overflow-y-auto p-3 text-sm',
    // Stable handle for the review-click flash: the pane root is what `flashGitPane` pulses.
    'data-gitops': 'pane',
    children: [
      jsxs(Row, {
        children: [
          jsx('button', {
            type: 'button',
            'aria-expanded': searchOpen,
            onClick: () => setSearchOpen((o) => !o),
            className: 'flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-0.5 text-left text-xs',
            title: searchOpen ? t('search.collapse') : t('search.expand'),
            children: [
              jsx('svg', {
                className: 'gitops-chevron shrink-0',
                style: { ...MUTED, transform: searchOpen ? 'rotate(90deg)' : 'rotate(0deg)', width: 14, height: 14 },
                viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
                children: jsx('path', { d: 'M6 4l4 4-4 4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })
              }),
              jsx('span', { style: MUTED, children: t('search.toggle') }),
              fileBusy ? jsx('span', { className: 'gitops-spinner', role: 'status', 'aria-label': t('search.loading') }) : null
            ]
          }),
          jsx('div', { className: 'flex shrink-0', children: jsxs(DropdownMenu, { children: [
            jsx(DropdownMenuTrigger, {
              asChild: true,
              children: jsx(Button, {
                size: 'sm', variant: 'secondary',
                className: 'min-w-0',
                'aria-label': t('tgit.menu'),
                title: t('tgit.menu'),
                disabled: !repoReady,
                children: [
                  jsx('span', { className: 'truncate', children: t('tgit.menuLabel') }),
                  jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
                ]
              })
            }),
            jsx(DropdownMenuContent, {
              align: 'end',
              className: 'min-w-44',
              children: TGIT_MENU.map((cmd) => jsx(DropdownMenuItem, {
                onSelect: () => { if (repoReady) openTgit(cmd) },
                children: t(`tgit.${cmd}`)
              }, cmd))
            })
          ] }) })
        ]
      }),
      jsx('div', {
        className: 'gitops-search-body shrink-0',
        'data-open': searchOpen ? 'true' : 'false',
        children: jsx('div', {
          className: 'min-h-0 overflow-hidden',
          children: jsxs('div', { className: 'gitops-search-content flex flex-col gap-1 px-0.5 pb-1', children: [
            jsxs('div', { className: 'grid grid-cols-2 gap-1', children: [
              jsx('input', {
                value: searchTerm,
                'aria-label': t('search.term'),
                onChange: (e) => setSearchTerm(e.target.value),
                placeholder: t('search.term'),
                className: 'rounded border px-1.5 py-0.5 text-xs',
                style: STROKE
              }),
              jsx('input', {
                value: searchSuffix,
                'aria-label': t('search.suffix'),
                onChange: (e) => setSearchSuffix(e.target.value),
                placeholder: t('search.suffix'),
                className: 'rounded border px-1.5 py-0.5 text-xs',
                style: STROKE
              })
            ] }),
            jsxs('div', { className: 'flex items-center justify-between px-0.5', children: [
              jsx('span', { className: 'text-xs', style: MUTED,
                children: t('search.count', onDisk.length, visibleFiles.length) }),
              jsx('button', {
                type: 'button',
                onClick: () => { setSearchTerm(''); setSearchSuffix('') },
                disabled: !searchTerm && !searchSuffix,
                className: 'rounded px-1 py-0.5 text-xs hover:bg-(--ui-row-hover-background) disabled:opacity-40',
                style: MUTED,
                title: t('search.clearTip'),
                children: t('search.clear')
              })
            ] }),
            jsx(SearchList, {
              all: onDisk,
              browserSuffixes,
              files: visibleFiles,
              filterActive,
              loading: fileBusy && !fileList.length,
              query: `${term}\u0000${suffix}`,
              onOpen: openInEditor,
              onOpenWith: openWithDefault
            }, repo)
          ] })
        })
      }),
        // Hairline dividing the File module (search) from the Git module below.
        jsx('div', { className: 'h-px shrink-0', style: { background: 'var(--ui-stroke-secondary)' } }),
      jsxs(Row, {
        children: [
          jsx(Button, {
            size: 'sm', variant: 'secondary',
            className: 'min-w-0 flex-1',
            onClick: () => void openRepoFolder(),
            disabled: !repoReady,
            title: repoReady ? t('tip.openFolder', repo) : undefined,
            children: t('button.openFolder')
          }),
          jsx(Button, {
            size: 'sm', variant: 'secondary',
            className: 'min-w-0 flex-1',
            onClick: () => void openTgit('log'),
            disabled: !repoReady,
            title: repoReady ? t('tgit.logTip') : undefined,
            children: t('tgit.log')
          }),
          jsx(Button, {
            size: 'sm', variant: 'secondary',
            className: 'min-w-0 flex-1',
            onClick: () => { reloadIndex(); void scan(base, true) },
            disabled: Boolean(busy) || !base,
            children: busy === 'scan' ? t('button.scan') : t('button.refresh')
          })
        ]
      }),
      // 项目下拉：切到别的 Hermes 项目只改本面板作用的目录，不动对话；切对话后自动跟随。
      jsx(ProjectMenu, {
        projects,
        active: activeProject,
        onPick: pickProject,
        onOpen: loadProjects,
        disabled: Boolean(busy) || Boolean(pending),
        t
      }),
      repoList,
      // Remote configuration belongs to a branch. Re-read it after switching
      // branches, even if the work tree itself stayed the same.
      jsx(RemoteMenu, {
        repo: repoReady && status ? repo : '',
        cwd: base,
        disabled,
        onBusy: onBranchBusy,
        onChanged: afterBranchChange
      }, `${repo}:remote-pick:${status?.branch}:${status?.upstream}`),
      jsx(BranchMenu, {
        repo: repoReady ? repo : '',
        cwd: base,
        branch: status ? status.branch : '',
        disabled,
        onBusy: onBranchBusy,
        onSwitched: afterBranchChange
      }, repo),
      jsx(RemoteBranchMenu, {
        repo: repoReady ? repo : '',
        cwd: base,
        upstream: status ? status.upstream : '',
        disabled,
        onBusy: onBranchBusy,
        onSwitched: afterBranchChange
      }, `${repo}:remote`),
      // The operation banner sits between the repo list and its files: the conflicts it
      // talks about are in that list, and every mutation button below is disabled because
      // of it.
      pending
        ? jsxs('div', {
            className: 'flex shrink-0 items-center gap-1 rounded border px-1.5 py-1 text-xs',
            style: { ...STROKE, color: 'var(--ui-orange)' },
            title: t('operation.hint'),
            children: [
              jsx('span', { className: 'min-w-0 flex-1 truncate',
                children: t('operation.inProgress', t(`operation.${pending}`)) }),
              jsx(Button, { size: 'sm', disabled: Boolean(busy),
                onClick: () => void finishOperation('continue'),
                children: t('button.opContinue') }),
              pending !== 'merge'
                ? jsx(Button, { size: 'sm', variant: 'secondary', disabled: Boolean(busy),
                    onClick: () => void finishOperation('skip'),
                    children: t('button.opSkip') })
                : null,
              jsx(Button, { size: 'sm', variant: 'secondary', disabled: Boolean(busy),
                onClick: () => void finishOperation('abort'),
                children: t('button.opAbort') })
            ]
          })
        : null,
      files.length
        ? jsx(FileList, { browserSuffixes, files, pickedSet, onPick, onOpen: openItem, onOpenWith: openWithDefault })
        : jsx('div', {
            className: 'min-h-8 flex-1 overflow-auto rounded border p-1 text-xs',
            style: { ...STROKE, ...MUTED },
            // A failed probe is never dressed up as a clean tree.
            children: jsx('div', { className: 'p-1',
              children: !repoReady ? statusError || t('git.noGit') : statusError || t(status ? 'git.clean' : 'git.loading') })
          }),
      jsx(Textarea, {
        value: message,
        'aria-label': t('message.placeholder'),
        rows: 3,
        placeholder: t('message.placeholder'),
        onChange: (e) => setMessage(e.target.value),
        className: 'text-xs',
        // Same hairline as the workspace box above: the shared input chrome
        // tints its border off --dt-input-border (7% / 4% in dark), which reads
        // too dark next to the stroke-secondary borders around it.
        style: STROKE
      }),
      jsxs('div', { className: 'flex shrink-0 gap-1', children: [
        jsx(Button, { size: 'sm', variant: 'secondary', className: 'min-w-0 flex-1',
          disabled: disabled || !picked.length, onClick: generate,
          children: busy === 'info' ? t('button.generating') : t('button.generate') }),
        jsx(ShipSplit, {
          value: shipDefault,
          busy,
          disabled,
          commitDisabled: !picked.length,
          onValueChange: setShipDefault,
          onTrigger: (id) => {
            if (id === 'commit') void doCommit()
            else if (id === 'push') void doPush()
            else void commitAndPush()
          }
        })
      ] }),
      jsxs('div', { className: 'grid shrink-0 grid-cols-3 gap-1', children: [
        jsx(Button, { size: 'sm', variant: 'secondary', className: 'w-full',
          disabled: disabled || allPicked || !files.length,
          onClick: () => setPicked(filePaths),
          children: t('button.all') }),
        jsx(Button, { size: 'sm', variant: 'secondary', className: 'w-full',
          disabled: disabled || !picked.length, onClick: () => setPicked([]),
          children: t('button.none') }),
        jsx(Button, { size: 'sm', variant: 'secondary', className: 'w-full',
          disabled: disabled || !picked.length, onClick: () => setDiscardRequest({ repo, status, picked }),
          children: busy === 'discard' ? t('button.discarding') : t('button.discard') })
      ] }),
      jsx(Button, { size: 'sm', variant: 'secondary', className: 'w-full shrink-0',
        disabled, onClick: doPull,
        children: busy === 'pull' ? t('button.pulling') : t('button.pull') }),
      logGroups.length
        ? jsx(LogPanel, {
            groups: logGroups,
            open: logOpen,
            onToggle: () => setLogOpen((o) => !o),
            onClear: () => setLogGroups([]),
            t
          })
        : null,
      jsx(Dialog, {
        open: Boolean(diff),
        onOpenChange: (open) => { if (!open) { diffSeq.current += 1; setDiff(null) } },
        children: jsx(DialogContent, {
          className: 'max-w-3xl',
          children: jsxs('div', {
            className: 'flex flex-col gap-2',
            children: [
              jsx(DialogHeader, {
                children: jsx(DialogTitle, {
                  className: 'truncate text-sm',
                  style: MONO,
                  children: diff ? diff.path : ''
                })
              }),
              jsx(DiffBody, { text: diff ? diff.text : '' }),
              diff && diff.truncated
                ? jsx('div', { className: 'text-xs', style: MUTED, children: t('diff.truncated') })
                : null
            ]
          })
        })
      }),
      jsx(Dialog, {
        open: confirmDiscard,
        onOpenChange: (open) => { if (!open) setDiscardRequest(null) },
        children: jsx(DialogContent, {
          className: 'max-w-md',
          children: jsxs('div', {
            className: 'flex flex-col gap-3',
            children: [
              jsx(DialogHeader, {
                children: jsx(DialogTitle, { className: 'text-sm', children: t('discard.title') })
              }),
              pickedTracked || pickedNew ? jsx('div', { className: 'text-xs', style: MUTED,
                children: t('discard.body', pickedTracked, pickedNew) }) : null,
              protectedCount ? jsx('div', { className: 'text-xs', style: { color: 'var(--ui-orange)' },
                children: t('discard.protected', protectedCount) }) : null,
              confirmDiscard ? jsxs('div', {
                className: 'rounded border p-2 text-xs',
                style: { ...STROKE, ...MONO, overflowWrap: 'anywhere' },
                children: [
                  jsx('div', { style: MUTED, children: repo }),
                  ...picked.slice(0, 8).map((path) => jsx('div', {
                    className: 'truncate', title: path, children: path
                  }, path)),
                  picked.length > 8 ? jsx('div', { style: MUTED, children: t('discard.more', picked.length - 8) }) : null
                ]
              }) : null,
              jsxs('div', { className: 'flex justify-end gap-2', children: [
                jsx(Button, { size: 'sm', variant: 'secondary', onClick: () => setDiscardRequest(null),
                  children: t('button.cancel') }),
                jsx(Button, { size: 'sm', disabled: !confirmDiscard || picked.length <= protectedCount, onClick: doDiscard, children: t('button.confirmDiscard') })
              ] })
            ]
          })
        })
      })
    ]
  })
}

// Pane-top project picker: the Hermes projects GET /projects returns (name + folders). Picking
// one switches the directory this pane acts on without touching the chat's workspace; a
// conversation switch drops the pick and follows that chat's project again (the mount effect).
function ProjectMenu({ projects, active, onPick, onOpen, disabled, t }) {
  const label = active ? active.name : t('project.pick')
  return jsxs(DropdownMenu, {
    onOpenChange: (next) => { if (next) void onOpen() },
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsx(Button, {
          size: 'sm', variant: 'secondary',
          className: 'w-full min-w-0 justify-between',
          disabled: Boolean(disabled),
          title: active && active.path ? active.path : t('project.title'),
          children: [
            jsx(Codicon, { name: 'project', size: '0.75rem', className: 'shrink-0' }),
            jsx('span', { className: 'min-w-0 flex-1 truncate text-left', children: label }),
            jsx(Codicon, { name: 'chevron-down', size: '0.7rem', className: 'shrink-0' })
          ]
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'start',
        className: 'min-w-44 max-h-72 overflow-auto',
        children: [
          jsxs(DropdownMenuItem, {
            onSelect: () => onPick(null),
            children: [
              jsx('span', { className: 'flex-1 truncate', children: t('project.follow') }),
              !active
                ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
                : null
            ]
          }),
          ...projects.map((p) => {
            const on = Boolean(active && active.id === p.id)
            return jsxs(DropdownMenuItem, {
              disabled: !p.path,
              onSelect: () => onPick(p),
              title: p.path,
              children: [
                jsx('span', { className: 'min-w-0 flex-1 truncate', children: p.name }),
                on
                  ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
                  : null
              ]
            }, p.id)
          }),
          projects.length
            ? null
            : jsx(DropdownMenuItem, { disabled: true, children: t('project.empty') })
        ]
      })
    ]
  })
}

// The per-suffix rule's editor menu: the concrete editors only (no 'auto' — a rule always
// names one), check mark on the current choice.
function EditorPicker({ value, onPick }) {
  const t = usePluginI18n(ID)
  return jsxs(DropdownMenu, { children: [
    jsx(DropdownMenuTrigger, {
      asChild: true,
      children: jsx(Button, {
        size: 'sm',
        variant: 'secondary',
        className: 'min-w-0 flex-1 justify-between',
        children: [
          jsx('span', { className: 'truncate', children: t(EDITOR_LABELS[value] || EDITOR_LABELS.winc) }),
          jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
        ]
      })
    }),
    jsx(DropdownMenuContent, {
      align: 'start',
      className: 'min-w-44',
      children: OPEN_EDITOR_CHOICES.map((id) => jsxs(DropdownMenuItem, {
        onSelect: () => onPick(id),
        children: [
          jsx('span', { className: 'flex-1 truncate', children: t(EDITOR_LABELS[id]) }),
          id === value
            ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
            : null
        ]
      }, id))
    })
  ] })
}

// Settings ▸ Plugins ▸ Git Ops. Local draft, saved on demand — a keystroke must not rewrite
// the stored record (a half-typed suffix would drop every file from search).
function SettingsPage() {
  const t = usePluginI18n(ID)
  const prefs = useValue($prefs)
  const [draft, setDraft] = useState(prefs)
  // One rule row expanded at a time, like the other list settings; -1 collapses all.
  const [editing, setEditing] = useState(-1)
  const set = (key) => (e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))
  const setRule = (index, patch) => setDraft((prev) => ({
    ...prev,
    openWith: prev.openWith.map((rule, at) => (at === index ? { ...rule, ...patch } : rule))
  }))
  const removeRule = (index) => {
    setDraft((prev) => ({ ...prev, openWith: prev.openWith.filter((_, at) => at !== index) }))
    setEditing((prev) => (prev === index ? -1 : prev > index ? prev - 1 : prev))
  }
  const addRule = () => {
    setDraft((prev) => ({
      ...prev,
      openWith: [...prev.openWith, { suffix: '', editor: 'vscode' }]
    }))
    setEditing(draft.openWith.length)
  }
  return jsxs('div', {
    className: 'flex flex-col gap-3 text-sm',
    children: [
      jsx('div', { className: 'text-xs', style: MUTED, children: t('settings.intro') }),
      jsxs('div', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.editorLabel') }),
        jsxs(DropdownMenu, { children: [
          jsx(DropdownMenuTrigger, {
            asChild: true,
            children: jsx(Button, {
              size: 'sm',
              variant: 'secondary',
              className: 'min-w-40 justify-between',
              children: [
                jsx('span', { children: t(EDITOR_LABELS[draft.editor] || EDITOR_LABELS.auto) }),
                jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
              ]
            })
          }),
          jsx(DropdownMenuContent, {
            align: 'start',
            className: 'min-w-44',
            children: EDITOR_CHOICES.map((id) => jsxs(DropdownMenuItem, {
              onSelect: () => setDraft((prev) => ({ ...prev, editor: id })),
              children: [
                jsx('span', { className: 'flex-1 truncate', children: t(EDITOR_LABELS[id]) }),
                id === draft.editor
                  ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
                  : null
              ]
            }, id))
          })
        ] }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.editorHint') })
      ] }),
      jsxs('div', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.rowClickLabel') }),
        jsxs(DropdownMenu, { children: [
          jsx(DropdownMenuTrigger, {
            asChild: true,
            children: jsx(Button, {
              size: 'sm',
              variant: 'secondary',
              className: 'min-w-40 justify-between',
              children: [
                jsx('span', { children: t(ROW_CLICK_LABELS[draft.changeClick] || ROW_CLICK_LABELS.tgit) }),
                jsx(Codicon, { name: 'chevron-down', size: '0.7rem' })
              ]
            })
          }),
          jsx(DropdownMenuContent, {
            align: 'start',
            className: 'min-w-44',
            children: ROW_CLICK_CHOICES.map((id) => jsxs(DropdownMenuItem, {
              onSelect: () => setDraft((prev) => ({ ...prev, changeClick: id })),
              children: [
                jsx('span', { className: 'flex-1 truncate', children: t(ROW_CLICK_LABELS[id]) }),
                id === draft.changeClick
                  ? jsx(Codicon, { name: 'check', size: '0.75rem', className: 'text-(--ui-text-tertiary)' })
                  : null
              ]
            }, id))
          })
        ] }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.rowClickHint') })
      ] }),
      jsxs('div', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.openWithLabel') }),
        ...draft.openWith.map((rule, index) => (editing === index
          ? jsxs('div', { className: 'flex items-center gap-1', children: [
              jsx(Input, {
                className: 'min-w-0 flex-1',
                placeholder: t('settings.openWithSuffix'),
                value: rule.suffix,
                onChange: (e) => setRule(index, { suffix: e.target.value })
              }),
              jsx(EditorPicker, { value: rule.editor, onPick: (id) => setRule(index, { editor: id }) }),
              jsx(Button, {
                size: 'sm', variant: 'secondary',
                onClick: () => setEditing(-1),
                children: t('settings.openWithDone')
              })
            ] }, `edit:${index}`)
          : jsxs('div', {
              className: 'flex items-center gap-1',
              style: index > 0 ? { borderTop: '1px solid var(--ui-stroke-tertiary)', paddingTop: 6 } : undefined,
              children: [
                jsx('span', {
                  className: 'min-w-0 flex-1 truncate text-xs',
                  children: `${rule.suffix || t('settings.openWithUnnamed')} → ${t(EDITOR_LABELS[rule.editor] || EDITOR_LABELS.winc)}`
                }),
                jsx('button', {
                  type: 'button',
                  className: 'rounded px-1 py-0.5 text-xs hover:bg-(--ui-row-hover-background)',
                  style: MUTED,
                  onClick: () => setEditing(index),
                  children: t('settings.openWithEdit')
                }),
                jsx('button', {
                  type: 'button',
                  className: 'rounded px-1 py-0.5 text-xs hover:bg-(--ui-row-hover-background)',
                  style: MUTED,
                  onClick: () => removeRule(index),
                  children: t('settings.openWithDelete')
                })
              ]
            }, index))),
        jsx('div', { className: 'flex', children: jsx(Button, {
          size: 'sm', variant: 'secondary',
          onClick: addRule,
          children: t('settings.openWithAdd')
        }) }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.openWithHint') })
      ] }),
      jsxs('label', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.ignoreLabel') }),
        jsx(Input, { value: draft.ignoreSuffixes, onChange: set('ignoreSuffixes') }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.ignoreHint') })
      ] }),
      jsxs('div', { className: 'flex items-center justify-between gap-2', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.browserToggle') }),
        jsx(Switch, {
          checked: Boolean(draft.browserOpen),
          onCheckedChange: (on) => setDraft((prev) => ({ ...prev, browserOpen: Boolean(on) }))
        })
      ] }),
      jsxs('label', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.browserLabel') }),
        jsx(Input, {
          value: draft.browserSuffixes,
          disabled: !draft.browserOpen,
          onChange: set('browserSuffixes')
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.browserHint') })
      ] }),
      jsxs('label', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.pollLabel') }),
        jsx(Input, {
          type: 'number', min: POLL_MIN_S, max: POLL_MAX_S,
          value: draft.pollSeconds, onChange: set('pollSeconds')
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.pollHint') })
      ] }),
      jsxs('label', { className: 'flex flex-col gap-1', children: [
        jsx('span', { className: 'text-xs font-medium', children: t('settings.depthLabel') }),
        jsx(Input, {
          type: 'number', min: DEPTH_MIN, max: DEPTH_MAX,
          value: draft.scanDepth, onChange: set('scanDepth')
        }),
        jsx('span', { className: 'text-xs', style: MUTED, children: t('settings.depthHint') })
      ] }),
      jsxs('div', { className: 'flex gap-2 pt-1', children: [
        jsx(Button, {
          size: 'sm',
          onClick: () => {
            const clean = savePrefs(draft)
            setDraft(clean)
            setEditing(-1)
            notifyGit({ kind: 'success', message: t('toast.prefsSaved') })
          },
          children: t('button.save')
        }),
        jsx(Button, {
          size: 'sm', variant: 'secondary',
          onClick: () => { setDraft(savePrefs(PREF_DEFAULTS)); setEditing(-1) },
          children: t('button.reset')
        })
      ] })
    ]
  })
}

export default {
  id: ID,
  name: 'Git Ops',
  description: 'Right-side Git pane with ten agent tools: status, diff, log, commit, push, pull, discard, operation finish, branch switching, a remote picker and per-suffix open rules — Settings ▸ Plugins ▸ Git Ops.',
  register(ctx) {

    rest = ctx.rest
    ctxRef = ctx
    store = ctx.storage

    injectCss(ctx)

    // Preferences are read once the storage door exists; before register they were defaults.
    $prefs.set(readPrefs())

    // The plugin's own strings, resolved against the app's active locale. Registered here
    // so every render (including the settings page) can translate immediately.
    ctx.i18n.register(MESSAGES)
    ctx.registerSettingsPage({
      id: 'prefs',
      title: 'Git Ops',
      icon: 'git-branch',
      order: 60,
      render: () => jsx(SettingsPage, {})
    })
    // Drop the ctx reference when THIS load is the current one: on a reload the new
    // instance registers before the old one disposes, and an unguarded null here would
    // strip the live plugin of its scoped timers.
    ctx.onDispose(() => { if (ctxRef === ctx) ctxRef = null })

    // The coding status bar above the composer opens core's review pane on click; redirect
    // that click to this plugin's own pane (flash it when it is already on screen).
    installReviewRedirect(ctx)

    // ctx.onEvent (not host.onEvent): the loader disposes these on reload/disable, so a
    // module swap cannot stack duplicate listeners. Replayed frames are old turns —
    // refreshing from them would undo nothing but wastes a status call, so drop them.
    const on = typeof ctx.onEvent === 'function' ? ctx.onEvent.bind(ctx) : host.onEvent.bind(host)
    for (const kind of GIT_EVENTS) {
      on(`plugin.${ID}.${kind}`, (event) => {
        if (!event || event.replayed) return
        const payload = event.payload || {}
        invalidateFiles(payload.repo)
        const prev = $gitChange.get()
        $gitChange.set({ seq: prev.seq + 1, kind, repo: payload.repo || '' })
        // An agent-side tool call did this one; no pane mutation ran, so the coding
        // bar still needs the poke.
        pokeCodingBar()
      })
    }
    // Tools that write the work tree outside git-ops' own doors (the agent's shell, a
    // script, a file edit) leave no plugin.<id>.* frame: poke the pane's change edge so a
    // commit made through `terminal` refreshes now instead of at the poll's backoff cap.
    on('tool.complete', (event) => {
      if (!event || event.replayed) return
      const payload = event.payload || {}
      if (typeof payload.name === 'string' && REPO_TOOLS.has(payload.name)) pokeRepoChange()
    })

    ctx.register({
      id: 'pane',
      area: 'panes',
      // 'Git' is a product name in both bundles, so the registration-time title stays literal.
      title: 'Git',
      order: 60,
      // uncloseable: PaneChrome takes the tab's close verb (✕, middle/⌘-click, Close menu, ⌘W) off
      // the pane, so the Git tab stays on the right rail. Trade-off: a zone holding an uncloseable
      // pane cannot be minimized/collapsed (tree-group `minimizable`).
      data: { placement: 'right', width: '380px', uncloseable: true },
      render: () => jsx(GitPane, {})
    })

    // Bottom status bar: the click-target that opens the pane above. A rendered item (not a
    // declarative `data` payload) because it reads live atoms — pane visibility and the
    // branch the pane last drew; ctx.register namespaces the id to `git-ops:statusChip`.
    ctx.register({
      id: 'statusChip',
      area: 'statusBar.right',
      order: 40,
      render: () => jsx(GitStatusChip, {})
    })
  }
}
