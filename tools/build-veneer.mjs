#!/usr/bin/env node
/**
 * Rebuild veneer/desktop/plugin.js from veneer/src/*.js.
 *
 *   node tools/build-veneer.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildVeneer, VENEER_DIR } from './veneer-bundle.mjs'
import { checkDesktop } from './check-desktop.mjs'

const target = path.join(VENEER_DIR, 'desktop', 'plugin.js')
const output = buildVeneer()

checkDesktop('veneer', output)
const changed = !fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== output
if (changed) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, output)
}

console.log(`${changed ? 'wrote' : 'unchanged'} ${path.relative(process.cwd(), target)} (${(Buffer.byteLength(output) / 1024).toFixed(1)} KiB)`)
