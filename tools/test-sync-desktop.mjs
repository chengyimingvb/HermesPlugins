#!/usr/bin/env node
/** Exercise the real sync CLI from a throwaway repo and throwaway Hermes homes. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MODULES } from './veneer-bundle.mjs'

const temp = path.resolve(os.tmpdir())
const sandbox = fs.mkdtempSync(path.join(temp, 'hermes-sync-test-'))
const repo = path.join(sandbox, 'repo')
const home = path.join(sandbox, 'home')
const profile = path.join(home, 'profiles', 'work')
const cli = path.join(repo, 'tools', 'sync-desktop-plugins.mjs')
const options = { cwd: repo, env: { ...process.env, HERMES_HOME: home }, windowsHide: true }
const desktop = path.join(home, 'desktop-plugins')
const alpha = path.join(repo, 'alpha')
const marker = path.join(desktop, 'alpha', '.hermes-package.json')
const managed = path.join(home, 'plugins', 'alpha')
const local = path.join(profile, 'plugins', 'alpha')
const veneer = path.join(repo, 'veneer')
const bundle = path.join(veneer, 'desktop', 'plugin.js')

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function read(file) {
  return fs.readFileSync(file, 'utf8')
}

function run(args, success = true) {
  const result = spawnSync(process.execPath, [cli, ...args], { ...options, timeout: 10000, encoding: 'utf8' })
  if (result.error) throw result.error
  assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr)
  return result.stdout + result.stderr
}

async function testWatch() {
  const child = spawn(process.execPath, [cli, '--watch', '--home', profile, 'alpha', 'veneer'], options)
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const until = async (check, label) => {
    for (let step = 0; step < 160 && child.exitCode === null; step++) {
      if (check()) return
      await delay(40)
    }
    assert.fail(`${label}\n${log}`)
  }
  try {
    await until(() => log.includes('watching 2 plugin(s)'), 'watcher did not start')
    const backend = path.join(alpha, 'dashboard', 'plugin_api.py')
    const module = path.join(veneer, 'src', MODULES[0][0])
    const published = path.join(desktop, 'veneer', 'plugin.js')
    const initial = read(published)
    write(backend, 'code = 2')
    write(module, 'broken source')
    await until(() => read(path.join(local, 'dashboard', 'plugin_api.py')) === 'code = 2'
      && log.includes('missing export default'), 'same-window Python save or build failure was lost')
    assert.equal(read(published), initial)
    write(module, 'export default { fixed: true }')
    const added = path.join(alpha, 'extra', 'new.py')
    write(added, 'value = 1')
    await until(() => read(published).includes('fixed: true')
      && fs.existsSync(path.join(local, 'extra', 'new.py')), 'watch did not recover or detect new directories')
    write(added, 'value = 2')
    await until(() => read(path.join(local, 'extra', 'new.py')) === 'value = 2', 'new directory was not watched')
    const entry = path.join(alpha, 'desktop', 'plugin.js')
    const installed = path.join(managed, 'desktop', 'plugin.js')
    const lastGood = read(installed)
    write(entry, 'export default {')
    await until(() => log.includes('alpha syntax check failed'), 'invalid entry was not detected')
    assert.equal(read(installed), lastGood)
    write(entry, 'export default { fixed: true }')
    await until(() => read(installed) === read(entry), 'watch did not recover from an invalid entry')
    console.log('  PASS watch follows Python and new directories, handles concurrent edits and recovers from a broken build')
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  }
}

try {
  fs.mkdirSync(path.dirname(cli), { recursive: true })
  for (const name of ['sync-desktop-plugins.mjs', 'veneer-bundle.mjs', 'check-desktop.mjs']) {
    fs.copyFileSync(new URL(name, import.meta.url), path.join(repo, 'tools', name))
  }
  write(path.join(alpha, 'desktop', 'plugin.js'), 'desktop-1')
  write(path.join(alpha, 'desktop', '.hermes-package.json'), 'untrusted')
  write(path.join(alpha, 'dashboard', 'plugin_api.py'), 'code = 1')
  write(path.join(alpha, 'plugin.yaml'), 'name: alpha')
  write(path.join(alpha, 'tests', 'example.py'), '# test')
  write(path.join(alpha, 'dashboard', '__pycache__', 'compiled.pyc'), 'cache')
  write(path.join(alpha, '.venv', 'venv.py'), 'venv')
  write(bundle, 'outdated')
  assert.match(run([]), /not installed/)
  assert.ok(!fs.existsSync(home))
  run(['alpha'])
  assert.equal(read(path.join(desktop, 'alpha', 'plugin.js')), 'desktop-1')
  assert.ok(!fs.existsSync(marker) && !fs.existsSync(managed))
  assert.equal(read(bundle), 'outdated')
  assert.match(run([]), /alpha: already current/)
  console.log('  PASS only named or installed plugins sync and unrelated broken veneer is not built')

  const source = path.join(managed, 'desktop')
  write(path.join(source, 'plugin.js'), 'old')
  write(path.join(local, 'plugin.yaml'), 'old')
  write(path.join(alpha, 'desktop', 'plugin.js'), 'desktop-2')
  write(marker, JSON.stringify({ source }))
  const args = ['--home', profile, 'alpha']
  run(args)
  assert.equal(read(path.join(desktop, 'alpha', 'plugin.js')), 'desktop-1')
  assert.ok(!fs.existsSync(path.join(profile, 'desktop-plugins')))
  for (const target of [managed, local]) {
    assert.equal(read(path.join(target, 'desktop', 'plugin.js')), 'desktop-2')
    assert.equal(read(path.join(target, 'dashboard', 'plugin_api.py')), 'code = 1')
    for (const skip of ['tests', 'dashboard/__pycache__', '.venv', 'desktop/.hermes-package.json']) {
      assert.ok(!fs.existsSync(path.join(target, skip)))
    }
  }
  assert.doesNotMatch(run(args), /synced /)
  console.log('  PASS shared desktop marker, separate profile package, ignored folders and no-op re-import')

  const entry = path.join(alpha, 'desktop', 'plugin.js')
  write(path.join(alpha, 'dashboard', 'plugin_api.py'), 'code = 99')
  for (const [input, error] of [
    ['', /empty desktop/],
    ['export default {', /syntax check failed/],
    ["  import './local.js'", /unsupported desktop imports: .\/local.js/],
    ["export { fn } from 'node:fs'", /unsupported desktop imports: node:fs/]
  ]) {
    write(entry, input)
    assert.match(run(args, false), error)
    for (const target of [managed, local]) {
      assert.equal(read(path.join(target, 'desktop', 'plugin.js')), 'desktop-2')
      assert.equal(read(path.join(target, 'dashboard', 'plugin_api.py')), 'code = 1')
    }
  }
  write(entry, 'desktop-2')
  write(path.join(alpha, 'dashboard', 'plugin_api.py'), 'code = 1')
  console.log('  PASS invalid entries and unsupported imports leave desktop and backend copies intact')

  const outside = path.join(sandbox, 'other', 'plugins', 'alpha', 'desktop')
  write(path.join(outside, 'plugin.js'), 'protected')
  write(marker, JSON.stringify({ source: outside }))
  assert.match(run(args, false), /outside/)
  assert.equal(read(path.join(outside, 'plugin.js')), 'protected')
  write(marker, JSON.stringify({ source }))
  const linked = path.join(local, 'linked')
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
  write(path.join(alpha, 'linked', 'plugin.js'), 'new')
  write(path.join(alpha, 'desktop', 'plugin.js'), 'desktop-3')
  assert.match(run(args, false), /linked path/)
  assert.equal(read(path.join(outside, 'plugin.js')), 'protected')
  assert.equal(read(path.join(source, 'plugin.js')), 'desktop-2')
  fs.unlinkSync(linked)
  console.log('  PASS out-of-home markers and linked subfolders fail before any destination changes')

  const published = path.join(desktop, 'veneer', 'plugin.js')
  write(published, 'installed')
  run(['veneer'], false)
  assert.equal(read(published), 'installed')
  write(path.join(veneer, 'src', 'veneer.js'), 'export default { id: "veneer" }')
  for (const [module] of MODULES) {
    write(path.join(veneer, 'src', module), 'export default {}')
  }
  const first = path.join(veneer, 'src', MODULES[0][0])
  write(first, 'export default { bad: }')
  assert.match(run(['veneer'], false), /syntax check failed/)
  assert.equal(read(published), 'installed')
  assert.equal(read(bundle), 'outdated')
  write(first, 'export default { valid: true }')
  fs.unlinkSync(bundle)
  run([])
  assert.match(read(bundle), /valid: true/)
  assert.equal(read(published), read(bundle))
  console.log('  PASS failed or syntactically invalid builds never publish and missing veneer bundles are regenerated')
  await testWatch()
  console.log('ALL PASS')
} finally {
  if (path.dirname(sandbox) === temp && path.basename(sandbox).startsWith('hermes-sync-test-')) {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 })
  }
}
