#!/usr/bin/env node
/**
 * Rebuild veneer/desktop/plugin.js from veneer/src/*.js.
 *
 *   node tools/build-veneer.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildVeneer, VENEER_DIR } from './veneer-bundle.mjs'

const target = path.join(VENEER_DIR, 'desktop', 'plugin.js')
const output = buildVeneer()

fs.mkdirSync(path.dirname(target), { recursive: true })
fs.writeFileSync(target, output)

console.log(`wrote ${path.relative(process.cwd(), target)} (${output.split('\n').length} lines, ${(output.length / 1024).toFixed(1)} KB)`)
