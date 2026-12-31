/** Cross-module regressions exercised against the shipped single-file plugin. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'

const bundle = readFileSync(new URL('../veneer/desktop/plugin.js', import.meta.url), 'utf8')
const shell = bundle.slice(bundle.indexOf('// ── veneer shell')).replace('export default {', 'const plugin = {')
const load = new Function('atom', 'host', 'document', 'MutationObserver', 'COMPOSER_AREAS', 'ui',
  'const { Button, jsx, jsxs, useEffect, usePluginI18n, useState, useValue } = ui || {}\n' +
  'const { window, requestAnimationFrame, cancelAnimationFrame } = ui || {}\n' +
  shell + '\nreturn { plugin, saveSwitches, createMutationHub, createModuleScope, createQuickCommandsModule }')

function atom(value) {
  const listeners = new Set()
  return {
    get: () => value,
    get listenerCount() { return listeners.size },
    set(next) {
      value = next
      listeners.forEach(listener => listener(next))
    },
    subscribe(listener) {
      listeners.add(listener)
      listener(value)
      return () => listeners.delete(listener)
    }
  }
}

class Observer {
  constructor(callback) {
    Observer.current = this
    this.callback = callback
    this.queue = []
  }
  observe(target, options) { this.options = options }
  disconnect() { this.queue.length = 0 }
  deliver(...records) { this.callback([...this.queue.splice(0), ...records]) }
}

console.log('\n[logic] veneer · shared observer, scoped cleanup and asynchronous composer updates')
{
  const { createMutationHub, createModuleScope } = load(atom, {}, { body: {} }, Observer)
  const hub = createMutationHub()
  const calls = []
  const listen = (name, options) => hub.subscribe(records => calls.push([name, ...records]), options)
  listen('layout', { childList: true })
  const stopTabs = listen('tabs', { childList: true, attributes: true, attributeFilter: ['class'] })
  listen('fade', { attributes: true, attributeFilter: ['data-session-switching'] })
  const observer = Observer.current
  const child = { type: 'childList' }
  const style = { type: 'attributes', attributeName: 'class' }
  const fade = { type: 'attributes', attributeName: 'data-session-switching' }
  observer.deliver(style)
  assert.deepEqual(calls.splice(0), [['tabs', style]])
  observer.deliver(child, fade, style, child)
  assert.deepEqual(calls.splice(0), [['layout', child, child], ['tabs', child, style, child], ['fade', fade]])
  observer.queue.push(child, style)
  stopTabs()
  observer.deliver()
  assert.deepEqual(calls.splice(0), [['layout', child]], 'switching a module preserves other queued records')
  const all = listen('attributes', { attributes: true })
  assert.equal(observer.options.attributeFilter, undefined)
  observer.deliver(style, fade, child)
  assert.deepEqual(calls.splice(0), [['layout', child], ['fade', fade], ['attributes', style, fade]])
  all()
  assert.deepEqual(observer.options.attributeFilter, ['data-session-switching'])
  listen('structure', { childList: true, attributes: true, attributeFilter: ['class'], elementsOnly: true })
  const timer = { type: 'childList', addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }
  const removal = { type: 'childList', addedNodes: [], removedNodes: [{ nodeType: 1 }] }
  observer.deliver(timer, fade, style, removal, timer)
  assert.deepEqual(calls.splice(0), [
    ['layout', timer, removal, timer], ['fade', fade], ['structure', style, removal]
  ], 'structural subscribers skip text replacements in mixed batches while retaining attributes and removals')
  observer.deliver(timer)
  assert.deepEqual(calls.splice(0), [['layout', timer]])
  hub.dispose()

  const cleanups = []
  let count = 0
  let lateTimer
  const scope = createModuleScope({
    onEvent: () => () => count++,
    setTimeout(fn) { lateTimer = fn; return () => count++ }
  }, 'sidebar', null, cleanups)
  const off = scope.onEvent('event', () => {})
  const cancel = scope.setTimeout(() => assert.fail('cancelled callback ran'), 50)
  scope.onDispose(() => { off(); cancel() })
  for (const cleanup of [...cleanups].reverse()) cleanup()
  lateTimer()
  assert.equal(count, 2, 'each SDK cleanup runs once even with explicit module disposal')
  console.log('  PASS observer delivers only subscribed records and scoped cleanups run once')
}

function element() {
  return {
    children: [], attrs: {}, isConnected: true,
    addEventListener(name, fn) { this[name] = fn },
    hasAttribute(name) { return name in this.attrs },
    getAttribute(name) { return this.attrs[name] },
    setAttribute(name, value) { this.attrs[name] = value },
    removeAttribute(name) { delete this.attrs[name] },
    appendChild(child) { this.children.push(child); child.parentNode = this },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this)
      this.parentNode = null
      this.isConnected = false
    }
  }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

{
  let scans = 0
  const newest = 'data-bubble-layout-newest'
  const makeRoot = () => ({
    ...element(), nodeType: 1,
    closest(selector) { return selector.includes('aui_thread-content') ? this : null },
    contains(node) { return this.children.includes(node) },
    querySelectorAll() { scans++; return this.children }
  })
  const row = root => ({
    ...element(), nodeType: 1, childElementCount: 0, attrs: { 'data-slot': 'aui_message-group' },
    compareDocumentPosition(other) { return root.children.indexOf(other) > root.children.indexOf(this) ? 4 : 0 }
  })
  const left = makeRoot()
  const right = makeRoot()
  left.appendChild(row(left))
  right.appendChild(row(right))
  const document = {
    head: element(), body: element(), getElementById: () => null, createElement: element,
    querySelectorAll: selector => selector.includes('aui_thread-content') ? [left, right] : []
  }
  const switches = {
    layout: true, process: false, sidebar: false, fade: false, newchat: false, tabs: true, commands: false
  }
  let dispose
  const { plugin } = load(atom, {}, document, Observer)
  const locale = atom('zh')
  plugin.register({
    storage: { get: key => key === 'switches' ? switches : undefined },
    i18n: { onLocaleChange: fn => locale.subscribe(fn) },
    onDispose(fn) { dispose = fn }
  })
  assert.equal(locale.listenerCount, 1)
  const observer = Observer.current
  const change = (target, addedNodes, removedNodes = []) => ({ type: 'childList', target, addedNodes, removedNodes })
  assert.equal(scans, 2)
  let walks = 0
  const token = change({ nodeType: 1, closest() { walks++ } }, [{ nodeType: 3 }])
  observer.deliver(...Array(100).fill(token))
  assert.equal(walks, 0, 'streamed text does not walk tab ancestors')
  const history = row(left)
  left.children.unshift(history)
  observer.deliver(change(left, [history]))
  assert.ok(!(newest in history.attrs), 'prepending history must not animate an old message')
  const tail = row(left)
  left.appendChild(tail)
  observer.deliver(change(left, [tail]), change(right, [], [{ nodeType: 1 }]))
  assert.ok(newest in tail.attrs)
  assert.ok(!(newest in right.children[0].attrs), 'an append in a different pane cannot replay this bubble')
  const another = row(left)
  left.children.unshift(another)
  observer.deliver(change(left, [another]))
  assert.ok(newest in tail.attrs && !(newest in another.attrs))
  assert.equal(scans, 2, 'history, new messages and unrelated removals avoid additional full transcript scans')
  dispose()
  assert.equal(locale.listenerCount, 0)
  console.log('  PASS history paging, split-pane animation isolation and incremental bubble updates')
}

{
  let scans = 0
  const document = {
    documentElement: element(), head: element(), body: element(),
    getElementById: () => null, createElement: element,
    querySelectorAll() { scans++; return [] }
  }
  document.documentElement.setAttribute('data-shell', 'portal')
  const entry = element()
  entry.closest = selector => selector === 'button.portal-new-session-main' ? entry : null
  const switches = {
    layout: false, process: false, sidebar: false, fade: false, newchat: true, tabs: false, commands: false
  }
  const window = { location: { hash: '#/session/a' } }
  let frame, dispose
  const { plugin } = load(atom, {}, document, Observer, {}, {
    window,
    requestAnimationFrame(fn) { frame = fn; return 1 },
    cancelAnimationFrame() { frame = null }
  })
  plugin.register({
    storage: { get: key => key === 'switches' ? switches : undefined },
    addEventListener(target, name, fn) { target[name] = fn; return () => { delete target[name] } },
    setTimeout() { return () => {} },
    onDispose(fn) { dispose = fn }
  })
  document.click({ target: entry })
  assert.ok(entry.hasAttribute('data-veneer-nc-pending'))
  const before = scans
  for (let i = 0; i < 120; i++) frame()
  assert.equal(scans, before, 'a slow session.create does not rescan the document on each frame')
  window.location.hash = '#/session/b'
  frame()
  assert.ok(!entry.hasAttribute('data-veneer-nc-pending'), 'silent navigation still clears the old loading state')
  document.click({ target: entry })
  dispose()
  assert.equal(frame, null)
  assert.equal(document.body.children.length, 0)
  assert.equal(document.click, undefined)
  console.log('  PASS pending new-chat waits without repeated DOM scans and detects silent route changes')
}

{
  const window = { location: { hash: '#/session/a' } }
  const surface = () => ({
    ...element(), nodeType: 1,
    matches: selector => selector === '[data-chat-surface][data-session-switching]'
  })
  const left = surface()
  const right = surface()
  const switching = 'data-session-switching'
  const skip = 'data-csf-skip'
  let scans = 0
  const document = {
    head: element(), body: element(), createElement: element, getElementById: () => null,
    querySelectorAll(selector) {
      scans++
      return selector === '[data-chat-surface]' ? [left] : []
    }
  }
  let frame = null
  let dispose
  const { plugin } = load(atom, {}, document, Observer, {}, {
    window,
    requestAnimationFrame(fn) { assert.equal(frame, null); frame = fn; return 1 },
    cancelAnimationFrame() { frame = null }
  })
  const advance = () => {
    const fn = frame
    frame = null
    fn()
  }
  const switches = {
    layout: false, process: false, sidebar: false, fade: true, newchat: false, tabs: false, commands: false
  }
  plugin.register({
    storage: { get: key => key === 'switches' ? switches : undefined },
    onDispose(fn) { dispose = fn }
  })
  assert.equal(frame, null, 'no frame loop until a surface starts switching')
  const mark = { type: 'attributes', target: left, attributeName: switching }
  left.setAttribute(switching, '')
  Observer.current.deliver(mark)
  const before = scans
  for (let i = 0; i < 60; i++) advance()
  assert.equal(scans, before, 'a long switch never re-queries the document per frame')
  window.location.hash = '#/'
  advance()
  assert.ok(left.hasAttribute(skip))
  right.setAttribute(switching, '')
  Observer.current.deliver({ type: 'childList', target: document.body, addedNodes: [right], removedNodes: [] })
  assert.ok(right.hasAttribute(skip), 'a newly mounted pane may already have its marker')
  left.removeAttribute(switching)
  Observer.current.deliver(mark)
  assert.ok(!left.hasAttribute(skip) && right.hasAttribute(skip))
  right.isConnected = false
  advance()
  assert.ok(!right.hasAttribute(skip))
  assert.equal(frame, null, 'removing the last marked surface stops the frame loop')
  dispose()
  console.log('  PASS switching surfaces track silent navigation, mounts and removals without per-frame scans')
}

{
  // Drive the actual settings buttons so both automatic migration and explicit
  // fill are checked through the same storage contract as the shipped plugin.
  const save = (record, action, edited) => {
    const jsx = (type, props) => ({ type, props })
    const ui = {
      jsx, jsxs: jsx, Button: 'button', useEffect() {}, usePluginI18n: () => key => key,
      useValue: store => store.get(),
      useState: init => [typeof init === 'function' ? edited ?? init() : init, () => {}]
    }
    const { createQuickCommandsModule } = load(atom, { notify() {} }, undefined, Observer, {}, ui)
    const commands = createQuickCommandsModule()
    let saved, dispose
    commands.register({
      storage: { get: () => record, set: (key, value) => { saved = value } },
      onDispose(fn) { dispose = fn }
    })
    const buttons = commands.settings().props.children.at(-1).props.children
    buttons.find(button => button.props.children === 'commands.button.' + action).props.onClick()
    dispose()
    return saved
  }
  const custom = Array.from({ length: 27 }, (_, i) => ({ label: '自定义' + i, prompt: '提示' + i }))
  const fix = { label: '修复', skill: 'systematic-debugging', prompt: '修复这个问题。' }
  const push = { label: '提交并推送', prompt: '只检查' }
  const migrated = save({ promptDefaults: 2, commands: [...custom, fix, push] }, 'save')
  assert.equal(migrated.commands.length, 30)
  assert.deepEqual(migrated.commands.slice(0, 3).map(c => c.label), ['执行', '修复', '提交并推送'])
  assert.equal(migrated.commands[1].prompt, fix.prompt, 'v2 has already migrated legacy prompts')
  assert.equal(migrated.commands[2].prompt, push.prompt)
  assert.deepEqual(migrated.commands.slice(3).map(c => c.label), custom.map(c => c.label))
  assert.deepEqual(save(migrated, 'fill'), migrated, 'filling a full list never evicts a custom row')
  const draft = { promptDefaults: 3, commands: [...custom, { label: '  执行  ', prompt: '保留我的修改' }] }
  const filled = save(migrated, 'fill', draft)
  assert.equal(filled.commands[0].prompt, '保留我的修改', 'normalize edited labels before merging defaults')
  assert.equal(filled.commands.length, 30)
  assert.deepEqual(save({ commands: [] }, 'save').commands, [])
  assert.equal(save({ commands: [] }, 'fill').commands.length, 16, 'explicitly filling an empty list is allowed')
  const future = { promptDefaults: 4, commands: [{ ...fix, color: 'ask' }] }
  assert.deepEqual(save(future, 'save'), future, 'newer settings keep their version and skip old migrations')
  console.log('  PASS versioned quick-command migration, capacity limits and explicit fill')
}

{
  const focused = atom('a')
  const host = { state: {
    focusedSessionId: focused, busy: atom(false), busyBySession: atom({}), awaitingResponse: atom(false)
  } }
  let sidebarScans = 0
  let paints = 0
  const document = {
    head: element(), body: element(), createElement: element, getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
    querySelectorAll(selector) {
      if (selector === '.portal-sidebar') sidebarScans++
      if (selector.startsWith('[data-chat-surface]')) paints++
      return []
    }
  }
  const events = new Map()
  const timers = new Set()
  const switches = {
    layout: false, process: true, sidebar: true, fade: false, newchat: false, tabs: false, commands: false
  }
  let dispose
  const { plugin, saveSwitches } = load(atom, host, document, Observer)
  plugin.register({
    storage: { get: key => key === 'switches' ? switches : undefined, set() {} },
    onEvent(type, listener) {
      const group = events.get(type) || new Set()
      group.add(listener)
      events.set(type, group)
      return () => group.delete(listener)
    },
    setTimeout(fn) { timers.add(fn); return () => timers.delete(fn) },
    addEventListener: () => () => {},
    onDispose(fn) { dispose = fn }
  })
  assert.equal(sidebarScans, 1, 'immediate store subscriptions share a single initial sweep')
  let walks = 0
  const timer = { type: 'childList', target: { nodeType: 1, closest() { walks++ } },
    addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }
  Observer.current.deliver(...Array(100).fill(timer))
  assert.equal(walks, 0, 'text-only updates need no transcript or sidebar ancestor search')
  assert.equal(sidebarScans, 1)
  saveSwitches({ sidebar: false })
  const send = (type, session_id) => {
    for (const listener of events.get(type)) listener({ type, session_id })
  }
  for (const [start, end] of [
    ['approval.request', 'request.cancel'],
    ['clarify.request', 'clarify.settled'],
    ['tool.start', 'message.complete']
  ]) {
    const before = paints
    send(start, 'a')
    assert.ok(paints > before, 'foreground activity opens the live line')
    focused.set('b')
    const idle = paints
    send(end, 'a')
    focused.set('a')
    assert.equal(paints, idle, end + ' cleared the background session before focus returned')
  }
  send('message.start')
  send('tool.start')
  focused.set('b')
  const idle = paints
  send('message.complete', 'b')
  send('tool.complete')
  send('message.complete')
  focused.set('a')
  assert.equal(paints, idle, 'a late unscoped completion never lights up another chat')
  dispose()
  assert.equal(timers.size, 0)
  assert.ok([...events.values()].every(group => group.size === 0))
  console.log('  PASS initial sidebar work, text-only mutations and background turn settlement')
}

{
  const strip = element()
  const dock = { querySelector: () => strip }
  const lane = element()
  const anchor = { insertAdjacentElement(position, button) {
    lane.appendChild(button)
    button.closest = () => dock
  } }
  lane.querySelector = selector => selector === 'button' ? anchor : lane.children[0]
  let scans = 0
  const document = {
    head: element(), body: element(), createElement: element,
    querySelectorAll(selector) {
      if (selector === '[data-slot="composer-leading-actions"]') {
        scans++
        return [lane]
      }
      return selector === '[data-veneer-qc-btn]' ? lane.children.slice() : []
    }
  }
  const listeners = new Set()
  const storage = { switches: {
    layout: false, process: false, sidebar: false, fade: false, newchat: false, tabs: false, commands: true
  } }
  let dispose, expand
  const ctx = {
    storage: { get: key => storage[key], set: (key, value) => { storage[key] = value } },
    addEventListener(target, type, listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    register(entry) { expand = entry.data.handler; return () => { expand = null } },
    onDispose(fn) { dispose = fn }
  }
  const catalogs = []
  const focused = atom('a')
  const drafts = new Map()
  const notices = []
  const host = {
    state: { focusedSessionId: focused },
    request() {
      const next = deferred()
      catalogs.push(next)
      return next.promise
    },
    composer: {
      getDraft: target => drafts.get(target),
      setDraft(target, text) { drafts.set(target, text); return true }
    },
    notify: message => notices.push(message)
  }
  const { plugin, saveSwitches } = load(atom, host, document, Observer, { middleware: 'composer.middleware' })
  plugin.register(ctx)
  await flush()
  const open = () => lane.children[0].click()
  const pick = label => {
    open()
    strip.children[0].children[0].children.find(node => node.textContent === label).click()
  }
  const observer = Observer.current
  let composerWalks = 0
  const typing = { type: 'childList', target: { closest() { composerWalks++ } },
    addedNodes: [{ nodeType: 3 }] }
  open()
  assert.equal(listeners.size, 2)
  strip.children[0].isConnected = false
  let removedQueries = 0
  observer.deliver(typing, { type: 'childList', removedNodes: [{ nodeType: 1, querySelector() { removedQueries++ } }] })
  await flush()
  assert.equal(listeners.size, 0, 'unmounting a whole dock releases its dismiss listeners')
  assert.equal(composerWalks, 0, 'text changes avoid composer ancestor searches even in a mixed batch')
  assert.equal(removedQueries, 0)
  assert.equal(scans, 1, 'typing and removing detached trees need no additional composer scan')
  const mount = { type: 'childList', addedNodes: [{ nodeType: 1, matches: () => true }] }
  observer.deliver(mount)
  observer.deliver(mount)
  await flush()
  assert.equal(scans, 2, 'same-turn composer mounts coalesce into a single scan')

  open()
  const staleChip = strip.children[0].children[0].children[0]
  assert.equal(focused.listenerCount, 1)
  focused.set('b')
  assert.equal(strip.children.length, 0, 'switching sessions by keyboard dismisses the original panel')
  assert.equal(focused.listenerCount, 0)
  assert.equal(listeners.size, 0)
  open()
  staleChip.click()
  await flush()
  assert.equal(strip.children.length, 1, 'a detached chip cannot dismiss the next panel')
  assert.equal(drafts.size, 0, 'a detached chip cannot write to a different draft')
  focused.set('a')

  const stalled = deferred()
  const read = host.composer.getDraft
  host.composer.getDraft = target => target === 'a' ? stalled.promise : read(target)
  pick('执行')
  await flush()
  host.composer.getDraft = read
  pick('继续')
  focused.set('b')
  pick('修改')
  await flush()
  assert.equal(drafts.get('b'), '@tool:修改 ')
  assert.equal(drafts.has('a'), false, 'the second insert awaits the first on that draft alone')
  stalled.resolve('')
  await flush()
  assert.equal(drafts.get('a'), '@tool:执行 \n\n@tool:继续 ')

  const write = host.composer.setDraft
  host.composer.setDraft = () => { host.composer.setDraft = write; throw new Error('refused') }
  pick('执行')
  pick('继续')
  await flush()
  assert.equal(notices.length, 1)
  assert.equal(drafts.get('b'), '@tool:修改 \n\n@tool:继续 ', 'failed insert does not block the next one')

  const late = deferred()
  host.composer.getDraft = () => late.promise
  pick('执行')
  await flush()
  saveSwitches({ commands: false })
  saveSwitches({ commands: true })
  await flush()
  assert.equal(catalogs.length, 2)
  catalogs[1].resolve({ skills: {}, pairs: [['/plan', 'Plan']] })
  await flush()
  catalogs[0].resolve({ skills: {}, pairs: [] })
  late.resolve('obsolete')
  await flush()
  assert.equal(drafts.get('b'), '@tool:修改 \n\n@tool:继续 ', 'a stopped registration cannot write its stale draft')
  assert.equal(expand({ text: '@tool:计划' }).text, '/plan ', 'late catalog answer cannot overwrite a newer one')
  assert.equal(expand({ text: ('@tool:继续 \x60@tool:继续\x60 ').repeat(500) }).text,
    ('继续。 \x60@tool:继续\x60 ').repeat(500))
  saveSwitches({ commands: false })
  saveSwitches({ commands: true })
  await flush()
  assert.equal(expand({ text: '@tool:审查' }).text, '/review ', 'a previous catalog cannot reject a new binding')
  open()
  dispose()
  assert.equal(focused.listenerCount, 0)
  assert.equal(listeners.size, 0)
  assert.equal(expand, null)
  console.log('  PASS composer rescans, panel cleanup, queued writes, restarts and code spans')
}
