#!/usr/bin/env node
/**
 * 卷帘窗能否被打进浏览器包。
 *
 * 不改 src/client/index.js 也能先验证：esbuild 以 `roll/index.js` 为入口
 * 单独打一遍，react 保持 external（和正式客户端一致），再检查入口导出与
 * 关键文案还在。正式整合时把它 import 进客户端入口并跑 `npm run build`。
 * Run: node test/roll-bundle.mjs
 */
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const result = await build({
  entryPoints: ['src/client/clipbay/roll/index.js'],
  bundle: true,
  write: false,
  // The real client is an IIFE loaded by DSH's module loader; react stays the
  // shell's copy. Compiling the same way here catches server-only imports early.
  format: 'iife',
  globalName: '__RollProbe',
  target: ['chrome120'],
  platform: 'browser',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'silent',
})

const output = result.outputFiles[0].text
assert.ok(output.length > 5000, 'the roll bundle is not empty')
assert.ok(/SingRoll/.test(output), 'the overlay component survives bundling')
assert.ok(/canEditSingMaterial/.test(output), 'the mount helper is exported')
assert.ok(/改谱/.test(output), 'the entry label is in the bundle')
assert.ok(/clipbay\/score\/render/.test(output), 'the preview route is wired')
assert.ok(!/^\s*import\s/m.test(output), 'the bundle has no ESM imports left to the page')
assert.ok(!/node:fs|node:path/.test(output), 'no Node built-ins reach the browser bundle')
console.log(`Roll bundle: ${(output.length / 1024).toFixed(1)} KB, binding and routes present`)

// The one-line integration entry must compile on its own too: it registers the
// implementation at plugin load and maps the clip-bay context to the overlay.
const register = await build({
  entryPoints: ['src/client/clipbay/roll/register.js'],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__RollRegisterProbe',
  target: ['chrome120'],
  platform: 'browser',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'silent',
})
const registerOutput = register.outputFiles[0].text
assert.ok(/registerPianoRoll/.test(registerOutput), 'the register entry installs the hook')
assert.ok(/Render/.test(registerOutput), 'the register entry declares the panel-mounted Render')
assert.ok(!/node:fs|node:path/.test(registerOutput), 'the register entry stays browser-only')
console.log(`Roll register bundle: ${(registerOutput.length / 1024).toFixed(1)} KB`)
