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
const files = [{ path: 'a.txt', code: '.M' }, { path: 'b.txt', code: '??' }]
let revision = 1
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
    return { ok: true, data: { path: repo, branch: 'main', files, sig: String(revision) } }
  }
  if (route === '/projects') return { ok: true, data: { projects: [] } }
  if (route === '/files') return { ok: true, data: { files: await fileRead.promise } }
  if (route === '/commit-info') return { ok: true, data: { message: await info.promise } }
  if (route === '/discard') return { ok: true, data: { discarded: options.body.paths } }
  if (route === '/tgit-command') return { ok: true, data: { launched: true, command: options.body.command } }
  throw Error('Unexpected request ' + route)
}

Object.assign(bindings, {
  useMemo, useEffect, useState, useRef, atom, host, jsx, jsxs: jsx,
  useCallback: (fn, deps) => useMemo(() => fn, deps), memo: (fn) => fn,
  useValue: (state) => state.get(), usePluginI18n: () => t,
  document: dom, window: dom, FocusEvent: class {}, mockRest: rest
})
const plugin = new Function(...Object.keys(bindings), `${body}
  rest = mockRest
  ctxRef = { setTimeout: () => () => {} }
  return { GitPane, treeRows, cacheKey, fileCache, readFiles, invalidateFiles, $gitChange }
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
node('FileList').onPick('b.txt', false)
node('Textarea').onChange({ target: { value: 'my draft' } })
render()
button('refresh').onClick()
await settle()
assert.equal(node('BranchMenu').repo, '/work/sub')
assert.equal(node('Textarea').value, 'my draft')
assert.deepEqual([...node('FileList').pickedSet], ['a.txt'])
console.log('  PASS switch clears old files, refresh keeps submodule, draft and selection')

button('discard').onClick()
render()
assert.equal(dialog().open, true)
revision += 1
plugin.$gitChange.set({ seq: 1, repo: '/work/sub', kind: 'commit' })
render()
await settle()
assert.equal(dialog().open, false, 'a changed status invalidates a confirmation')
await button('confirmDiscard').onClick()
assert.equal(count('/discard'), 0)
button('discard').onClick()
render()
await button('confirmDiscard').onClick()
await settle()
assert.equal(count('/discard'), 1)
assert.deepEqual(calls.find((call) => call.route === '/discard').body.paths, ['a.txt'])
console.log('  PASS discard requires a current confirmation and sends only the reviewed paths')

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
console.log('  PASS late generated messages cannot overwrite a new draft or a different project')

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
console.log('  PASS collapsed directories allocate no child rows and expanded branches reuse ordering')

// TortoiseGit 界面命令：工具栏「日志」按钮 POST /tgit-command command=log。
const tgitLog = nodes.find((item) => item.props.children === 'tgit.log')
tgitLog.props.onClick()
await settle()
const tgitCall = calls.find((call) => call.route === '/tgit-command')
assert.equal(tgitCall.body.command, 'log')
assert.ok(tgitCall.body.repo, 'the selected repo is named in the request')
console.log('  PASS log button opens TortoiseGit Show Log for the selected repo')
