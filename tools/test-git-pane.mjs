// Exercise whole GitPane renders with controlled REST responses. Only the host,
// hook scheduler and JSX boundaries are stubbed. No checkout or live app is used.
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../git-ops/desktop/plugin.js', import.meta.url), 'utf8')
const bindings = {}
const body = source.slice(0, source.indexOf('export default {')).replace(
  /^import\s+\{([^}]+)\}\s+from '.+?'$/gm, (_, names) => {
    for (const name of names.split(',')) bindings[name.trim()] = name.trim()
    return ''
  })

function atom(value) {
  return { get: () => value, set: (next) => { value = next } }
}
function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

const hooks = []
let index = 0
let effects = []
function useRef(initial) {
  return hooks[index++] ??= { current: initial }
}
function useState(initial) {
  const ref = useRef(initial)
  return [ref.current, (next) => { ref.current = typeof next === 'function' ? next(ref.current) : next }]
}
function useMemo(fn, deps) {
  const slot = useRef()
  if (!slot.current || deps.some((dep, i) => !Object.is(slot.current.deps[i], dep))) {
    slot.current = { deps, value: fn() }
  }
  return slot.current.value
}
function useEffect(fn, deps) {
  const slot = useRef()
  useMemo(() => effects.push(() => {
    slot.cleanup?.()
    slot.cleanup = fn()
  }), deps)
}
const t = (key, ...args) => [key, ...args].join(' ')
const jsx = (type, props, key) => ({ type: type.name || type, props, key })
const dom = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, visibilityState: 'visible' }
const cwd = atom('/work')
const host = { state: { cwd, focusedSessionId: atom(''), focusedStoredSessionId: atom('') }, notify() {} }
const calls = []
let now = 1000000
const timers = new Set()
const schedule = (run, ms) => {
  const timer = { run, ms }
  timers.add(timer)
  return () => timers.delete(timer)
}
const frames = new Map()
let frameId = 0
const files = [{ path: 'a.txt', code: '.M' }, { path: 'b.txt', code: '??' }]
let revision = 1
let operation = ''
let heldStatus
let info
let fileRead
const rest = async (url, options) => {
  const [route, query] = url.split('?')
  const repo = new URLSearchParams(query).get('repo')
  calls.push({ route, repo, body: options.body })
  if (route === '/repos') return { ok: true, data: { repos: [
    { path: '/work', kind: 'main', pending: true }, { path: '/work/sub', kind: 'submodule', pending: true }
  ] } }
  if (route === '/status') {
    if (heldStatus) await heldStatus.promise
    return { ok: true, data: { path: repo, branch: 'main', files, operation, sig: String(revision) } }
  }
  if (route === '/projects') return { ok: true, data: { projects: [] } }
  if (route === '/files') return { ok: true, data: { files: await fileRead.promise } }
  if (route === '/commit-info') return { ok: true, data: { message: await info.promise } }
  if (route === '/discard') return { ok: true, data: { discarded: options.body.paths } }
  if (route === '/commit') return { ok: true, data: { short: 'commit', header: 'test' } }
  if (route === '/push') return { ok: true, data: { verified: true, short: 'commit' } }
  if (route === '/pull') return { ok: false, error: 'merge failed' }
  if (route === '/tgit-command') return { ok: true, data: { launched: true, command: options.body.command } }
  throw Error('Unexpected request ' + route)
}

Object.assign(bindings, {
  useMemo, useEffect, useLayoutEffect: useEffect, useState, useRef, atom, host, jsx, jsxs: jsx,
  Date: class extends Date { static now() { return now } }, schedule,
  requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId },
  cancelAnimationFrame: (id) => frames.delete(id),
  useCallback: (fn, deps) => useMemo(() => fn, deps), memo: (fn) => fn,
  useValue: (state) => state.get(), usePluginI18n: () => t,
  document: dom, window: dom, FocusEvent: class {}, mockRest: rest
})
const plugin = new Function(...Object.keys(bindings), `${body}
  rest = mockRest
  ctxRef = { setTimeout: schedule }
  return { GitPane, FileList, treeRows, cacheKey, fileCache, readFiles, invalidateFiles, $gitChange, useWindowScroll }
`)(...Object.values(bindings))
let nodes
function render() {
  index = 0
  nodes = []
  const visit = (element) => {
    if (Array.isArray(element)) return element.forEach(visit)
    if (!element?.props) return
    nodes.push(element)
    visit(element.props.children)
  }
  visit(plugin.GitPane())
  for (const run of effects) run()
  effects = []
}
async function settle() {
  for (let pass = 0; pass < 3; pass += 1) {
    await new Promise((done) => setImmediate(done))
    render()
  }
}
const node = (type) => nodes.find((item) => item.type === type)?.props
const button = (label) => nodes.find((item) => item.props.children === 'button.' + label).props
const row = (path) => nodes.find((item) => item.key === path && item.type === 'button').props
const dialog = () => nodes.filter((item) => item.type === 'Dialog').at(-1).props
const count = (route) => calls.filter((item) => item.route === route).length
async function poll() {
  const active = [...timers].filter(({ ms }) => ms >= 2000)
  assert.equal(active.length, 1, 'one live poll timer')
  const [timer] = active
  timers.delete(timer)
  now += timer.ms
  await timer.run()
  await settle()
}

console.log('\n[logic] git-ops · pane transitions, file index and directory expansion')
render()
await settle()
assert.equal(count('/repos'), 1)
assert.equal(count('/status'), 2, 'one status per repo, including the selected one')
assert.equal(node('FileList').pickedSet.size, 2)
heldStatus = deferred()
row('/work/sub').onClick()
render()
assert.equal(node('FileList'), undefined, 'old files never appear under a new repo')
assert.equal(node('ShipSplit').disabled, true)
assert.equal(button('discard').disabled, true)
heldStatus.resolve()
heldStatus = null
await settle()
assert.equal(count('/status'), 3, 'the poll did not supersede the row click')
assert.equal(node('FileList').pickedSet.size, 2)
const activeRow = row('/work/sub')
assert.equal(activeRow['aria-current'], 'true')
node('FileList').onPick('b.txt', false)
node('Textarea').onChange({ target: { value: 'my draft' } })
render()
assert.equal(row('/work/sub'), activeRow, 'typing and picking reuse the rendered repo rows')
button('refresh').onClick()
await settle()
assert.equal(node('BranchMenu').repo, '/work/sub')
assert.equal(node('Textarea').value, 'my draft')
assert.deepEqual([...node('FileList').pickedSet], ['a.txt'])
console.log('  PASS switch clears old files, refresh keeps submodule, draft and selection')

button('discard').onClick()
render()
assert.equal(dialog().open, true)
const staleConfirm = button('confirmDiscard').onClick
revision += 1
plugin.$gitChange.set({ seq: 1, repo: '/work/sub', kind: 'commit' })
render()
await settle()
assert.equal(dialog().open, false, 'a changed status invalidates a confirmation')
await staleConfirm()
await button('confirmDiscard').onClick()
assert.equal(count('/discard'), 0)
button('discard').onClick()
render()
heldStatus = deferred()
const staleShip = node('ShipSplit').onTrigger
const discard = button('confirmDiscard').onClick()
await settle()
assert.equal(node('ShipSplit').disabled, true, 'write stays gated while status is pending')
assert.equal(row('/work').disabled, true)
row('/work').onClick()
assert.equal(node('BranchMenu').repo, '/work/sub')
staleShip('commit')
assert.equal(count('/commit'), 0)
heldStatus.resolve()
heldStatus = null
await discard
await settle()
assert.equal(count('/discard'), 1)
assert.deepEqual(calls.find((call) => call.route === '/discard').body.paths, ['a.txt'])
console.log('  PASS discard requires a current confirmation and sends only the reviewed paths')

heldStatus = deferred()
const pull = button('pull').onClick()
await settle()
assert.equal(node('ShipSplit').disabled, true, 'failed pull waits for conflict status')
heldStatus.resolve()
heldStatus = null
await pull
await settle()
assert.equal(node('ShipSplit').disabled, false)
const beforeShip = count('/status')
host.notify = () => { throw new Error('notification failed') }
node('ShipSplit').onTrigger('commitPush')
await settle()
host.notify = () => {}
assert.equal(count('/commit'), 1)
assert.equal(count('/push'), 1)
assert.equal(count('/status'), beforeShip + 1)
assert.equal(node('ShipSplit').disabled, false)
const branch = node('BranchMenu')
assert.equal(branch.onBusy(true), true)
assert.equal(node('RemoteMenu').onBusy(true), false, 'two menus cannot claim the same write')
branch.onBusy(false)
console.log('  PASS mutations wait for status on success and failure, commit-and-push reads once')

operation = 'rebase'
revision += 1
await poll()
assert.equal(row('/work').disabled, true)
row('/work').onClick()
await settle()
assert.equal(node('BranchMenu').repo, '/work/sub')
operation = ''
revision += 1
await poll()
assert.equal(row('/work').disabled, false)
console.log('  PASS repo rows stay disabled through writes and unfinished operations')

info = deferred()
const obsolete = button('generate').onClick()
node('FileList').onPick('b.txt', true)
render()
info.resolve('message for a different selection')
await obsolete
await settle()
assert.equal(node('Textarea').value, '')
info = deferred()
const generating = button('generate').onClick()
node('Textarea').onChange({ target: { value: 'typed while waiting' } })
info.resolve('obsolete generated message')
await generating
await settle()
assert.equal(node('Textarea').value, 'typed while waiting')
info = deferred()
const late = button('generate').onClick()
cwd.set('/elsewhere')
render()
await settle()
info.resolve('wrong project')
await late
await settle()
assert.equal(node('Textarea').value, '')
console.log('  PASS late generated messages respect selection, project and draft changes')

files.push({ path: 'nested/', code: '??' })
revision += 1
button('refresh').onClick()
await settle()
button('none').onClick()
node('FileList').onPick('nested/', true)
render()
button('discard').onClick()
render()
assert.equal(button('confirmDiscard').disabled, true)
assert.ok(nodes.some((item) => item.props.children === 'discard.protected 1'))
await button('confirmDiscard').onClick()
assert.equal(count('/discard'), 1)
console.log('  PASS nested repository alone cannot be discarded')

const { cacheKey, readFiles, fileCache, invalidateFiles, treeRows } = plugin
const read = (repo) => readFiles(cacheKey(repo, ['.meta']), repo, repo, ['.meta'])
fileRead = deferred()
const old = read('C:/work')
assert.equal(read('c:/WORK'), old)
const other = read('/other')
invalidateFiles('C:/Work')
assert.equal(read('/other'), other)
const first = fileRead
fileRead = deferred()
const fresh = read('C:/work')
first.resolve(['stale'])
assert.equal(await old, null)
assert.deepEqual(await other, ['stale'])
assert.equal(read('C:/work'), fresh, 'stale completion cannot drop a newer request')
fileRead.resolve(['z', 'a', 'ignore.META'])
assert.deepEqual(await fresh, ['a', 'z'])
assert.deepEqual(fileCache.get(cacheKey('C:/work', ['.meta'])).files, ['a', 'z'])
assert.equal(count('/files'), 3)
console.log('  PASS file listing coalesces by repo, rejects stale reads and filters once')

const paths = ['a-b.txt', 'a/z', 'a/n/sub', 'a.txt', 'a/1', 'b/y'].sort()
const root = { path: '', depth: -1, start: 0, end: paths.length }
const closed = treeRows(paths, root, new Set())
assert.deepEqual(closed.map((item) => item.path), ['a', 'b', 'a-b.txt', 'a.txt'])
assert.equal(closed[0].children, undefined)
const opened = treeRows(paths, root, new Set(['a', 'a/n']))
assert.deepEqual(opened.map((item) => item.path), ['a', 'a/n', 'a/n/sub', 'a/1', 'a/z', 'b', 'a-b.txt', 'a.txt'])
assert.equal(closed[1].children, undefined)
const cached = closed[0].children
treeRows(paths, root, new Set(['a']))
assert.equal(closed[0].children, cached)
const nested = treeRows(['inner/'], { path: '', depth: -1, start: 0, end: 1 }, new Set(['inner']))
assert.deepEqual(nested.map((item) => item.name), ['inner'])
console.log('  PASS collapsed directories allocate no child rows and expanded branches reuse ordering')

// TortoiseGit 界面命令：工具栏「日志」按钮 POST /tgit-command command=log。
const tgitLog = nodes.find((item) => item.props.children === 'tgit.log')
tgitLog.props.onClick()
await settle()
const tgitCall = calls.find((call) => call.route === '/tgit-command')
assert.equal(tgitCall.body.command, 'log')
assert.ok(tgitCall.body.repo, 'the selected repo is named in the request')
console.log('  PASS log button opens TortoiseGit Show Log for the selected repo')

fileRead = deferred()
nodes.find((item) => item.props.title === 'search.expand').props.onClick()
fileRead.resolve(['a.txt'])
await settle()
assert.deepEqual(node('SearchList').all, ['a.txt'])
const listings = count('/files')
await poll()
assert.equal(count('/files'), listings, 'unchanged status reuses the current index')
revision += 1
fileRead = deferred()
const lagging = fileRead
await poll()
assert.equal(count('/files'), listings + 1)
assert.deepEqual(node('SearchList').all, ['a.txt'], 'keep the old list until its replacement arrives')
revision += 1
fileRead = deferred()
fileRead.resolve(['a.txt', 'new.txt'])
await poll()
lagging.resolve(['stale.txt'])
await settle()
assert.equal(count('/files'), listings + 2)
assert.deepEqual(node('SearchList').all, ['a.txt', 'new.txt'])
assert.deepEqual(fileCache.get(cacheKey('/work', ['.meta'])).files, ['a.txt', 'new.txt'])
plugin.$gitChange.set({ seq: 10, kind: 'branch', repo: '/work/sub' })
render()
await settle()
assert.equal(count('/files'), listings + 2, 'a sibling repo event leaves the current search alone')
console.log('  PASS polls refresh changed file indexes, ignore stale reads and reuse unchanged listings')

// Run the shared scroll hook with just enough layout to model a scroll clamp.
hooks.length = 0
const viewport = { clientHeight: 240, scrollTop: 0 }
function windowFor(total, query = '') {
  index = 0
  const view = plugin.useWindowScroll(total, total > 150, query)
  view.ref.current = viewport
  for (const effect of effects) effect()
  effects = []
  return view
}
function flushFrames() {
  for (const [id, fn] of frames) {
    frames.delete(id)
    fn()
  }
}
let view = windowFor(5000)
viewport.scrollTop = 40000
view.onScroll({ currentTarget: viewport })
viewport.scrollTop = 48000
view.onScroll({ currentTarget: viewport })
assert.equal(frames.size, 1)
flushFrames()
view = windowFor(5000)
assert.equal(view.start, 1994)
assert.equal(view.end, 2016)
view.onScroll({ currentTarget: viewport })
windowFor(3, 'narrow')
assert.equal(frames.size, 0, 'a result change cancels stale scroll frames')
assert.equal(viewport.scrollTop, 0)
windowFor(5000)
assert.equal(windowFor(5000).start, 0, 'leaving a short result set restores the first rows')
console.log('  PASS virtual scrolling coalesces frames and resets after a short search result')

hooks.length = 0
index = 0
const changedList = plugin.FileList({ files: [{ path: 'sub/inner/', code: '??' }], pickedSet: new Set(), browserSuffixes: [] })
const changedRows = changedList.props.children.props.children.props.children
assert.equal(changedRows[0].props.children[1].props.children[1].props.children, 'inner/')
console.log('  PASS nested repositories show a folder name without phantom child files')
