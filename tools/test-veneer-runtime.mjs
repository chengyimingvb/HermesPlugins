/** Cross-module regressions exercised against the shipped single-file plugin. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'

const bundle = readFileSync(new URL('../veneer/desktop/plugin.js', import.meta.url), 'utf8')
const shell = bundle.slice(bundle.indexOf('// ── veneer shell')).replace('export default {', 'const plugin = {')
const load = new Function('atom', 'host', 'document', 'MutationObserver', 'COMPOSER_AREAS',
  shell + '\nreturn { plugin, saveSwitches, createMutationHub, createModuleScope }')

function atom(value) {
  const listeners = new Set()
  return {
    get: () => value,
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
  saveSwitches({ sidebar: false })
  let walks = 0
  Observer.current.deliver({ type: 'childList', target: { nodeType: 1, closest() { walks++ } },
    addedNodes: [{ nodeType: 3 }], removedNodes: [] })
  assert.equal(walks, 0, 'text-only updates need no transcript ancestor search')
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
  const typing = { type: 'childList', target: { closest: selector => selector.includes('composer-dock') },
    addedNodes: [{ nodeType: 3 }] }
  open()
  assert.equal(listeners.size, 2)
  strip.children[0].isConnected = false
  let removedQueries = 0
  observer.deliver(typing, { type: 'childList', removedNodes: [{ nodeType: 1, querySelector() { removedQueries++ } }] })
  await flush()
  assert.equal(listeners.size, 0, 'unmounting a whole dock releases its dismiss listeners')
  assert.equal(removedQueries, 0)
  assert.equal(scans, 1, 'typing and removing detached trees need no additional composer scan')
  const mount = { type: 'childList', addedNodes: [{ nodeType: 1, matches: () => true }] }
  observer.deliver(mount)
  observer.deliver(mount)
  await flush()
  assert.equal(scans, 2, 'same-turn composer mounts coalesce into a single scan')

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
  dispose()
  assert.equal(listeners.size, 0)
  assert.equal(expand, null)
  console.log('  PASS composer rescans, panel cleanup, queued writes, restarts and code spans')
}
