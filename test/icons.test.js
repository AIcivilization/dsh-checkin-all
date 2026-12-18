// 服务图标：内置服务的 logo 打包在 web/icons/，通过 /icons/ 路由按白名单提供
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHandler } from '../lib/server.js'
import { BUILTIN_IDS } from '../lib/custom-services.js'

const ROOT = process.cwd()

/** 从 panel.js 里抠出 ICON_FILES 映射（id → 文件名） */
async function iconMap() {
  const panel = await readFile(join(ROOT, 'web/panel.js'), 'utf8')
  const start = panel.indexOf('const ICON_FILES = {')
  assert.ok(start >= 0, 'panel.js 里应有 ICON_FILES 映射')
  const block = panel.slice(start, panel.indexOf('}', start))
  return new Map([...block.matchAll(/(?:'([a-z0-9-]+)'|([a-z0-9-]+)):\s*'([^']+)'/g)].map((m) => [m[1] || m[2], m[3]]))
}

test('服务图标：每个内置服务都有图标文件，内容是 PNG / SVG', async () => {
  const map = await iconMap()
  for (const id of BUILTIN_IDS) {
    assert.ok(map.has(id), `内置服务 ${id} 缺少图标映射`)
    const file = map.get(id)
    const buf = await readFile(join(ROOT, 'web/icons', file))
    assert.ok(buf.length > 100, `${file} 太小了`)
    if (file.endsWith('.svg')) {
      assert.match(buf.toString('utf8'), /^<svg/)
    } else {
      assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${file} 不是 PNG`)
    }
  }
  // 映射里写的文件都得真的存在，别指向一个漏提交的文件
  for (const file of new Set(map.values())) {
    await readFile(join(ROOT, 'web/icons', file))
  }
})

test('服务图标：/icons/ 只放行白名单里的 png / svg', async () => {
  const runner = { meta: () => [], metaAsync: async () => [] }
  const handler = createHandler({ prefix: '', pkgRoot: ROOT, runner, scheduler: null, version: 'test', log: () => {}, env: process.env })
  const srv = createServer(handler)
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    let res = await fetch(`${base}/icons/minimax.png`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/png')
    assert.ok((await res.arrayBuffer()).byteLength > 1000)

    res = await fetch(`${base}/icons/epic.svg`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') || '', /image\/svg\+xml/)

    for (const bad of ['/icons/nope.png', '/icons/..%2fpackage.json', '/icons/panel.js', '/icons/sub/a.png']) {
      res = await fetch(`${base}${bad}`)
      assert.equal(res.status, 404, bad)
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }
})
