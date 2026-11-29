// test/dumate.test.js — 百度 DuMate（搭子）双端签到：两端各查各领（mock fetch）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  normalizeDumateDualPanel, describeDumateDualPanel, desktopExtras,
  createDumateProvider, beijingDayKey, DUMATE_VERSION,
} from '../lib/providers/dumate.js'
import { addAccount } from '../lib/checkin-secrets.js'

const NOW = new Date('2026-11-02T03:20:00Z') // 北京 11-02

function info(over = {}) {
  return { hasIssued: false, totalTimes: 1, totalPoints: 500, signInDays: ['2026-11-01'], ...over }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('DuMate 双端归一化：一端已签一端可领 → 今天仍可领', () => {
  const panel = normalizeDumateDualPanel({
    web: info({ hasIssued: true, signInDays: ['2026-11-01', '2026-11-02'] }),
    desktop: info({ hasIssued: false, signInDays: ['2026-11-01', '2026-11-02'] }),
  }, NOW)
  assert.equal(panel.claimable, true)
  assert.equal(panel.today.status, 2)
  assert.deepEqual(panel.ends.map(e => e.issued), [true, false])
  assert.match(describeDumateDualPanel(panel), /网页端已签，客户端还没签/)
})

test('DuMate 双端归一化：两端都签了才算已签', () => {
  const days = ['2026-11-01', '2026-11-02', '2026-11-02']
  const panel = normalizeDumateDualPanel({
    web: info({ hasIssued: true, totalPoints: 1000, signInDays: days }),
    desktop: info({ hasIssued: true, totalPoints: 1000, signInDays: days }),
  }, NOW)
  assert.equal(panel.claimable, false)
  assert.equal(panel.today.status, 3)
  assert.match(describeDumateDualPanel(panel), /双端都已签过/)
})

test('DuMate 双端归一化：两端都没签', () => {
  const panel = normalizeDumateDualPanel({ web: info(), desktop: info() }, NOW)
  assert.equal(panel.claimable, true)
  assert.match(describeDumateDualPanel(panel), /都还没签/)
})

test('DuMate 双端归一化：一端读不到时不当成可领，也不当成已完成', () => {
  const panel = normalizeDumateDualPanel(
    { web: info({ hasIssued: true, signInDays: ['2026-11-01', '2026-11-02'] }), desktop: null },
    NOW,
    { desktop: new Error('网络超时') },
  )
  assert.equal(panel.claimable, false)
  assert.equal(panel.ends[1].issued, null)
  assert.match(describeDumateDualPanel(panel), /客户端状态读不到/)
})

test('DuMate 客户端附加头：设备号 / 渠道有就带，没有就只带版本和 default 渠道', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dm-extras-'))
  try {
    const env = { ...process.env, DUMATE_DATA_DIR: dir }
    const bare = await desktopExtras(env)
    assert.equal(bare['dumate-version'], DUMATE_VERSION)
    assert.equal(bare['x-dumate-channel'], 'default')
    assert.equal(bare['x-dumate-device-id'], undefined)

    await mkdir(join(dir, 'qianfan_desk_xdg', 'data', 'sts'), { recursive: true })
    await writeFile(join(dir, 'qianfan_desk_xdg', 'data', 'sts', 'device_id.json'), JSON.stringify({ device_id: 'dev-123' }))
    await writeFile(join(dir, 'channel_distributor'), 'official\n')
    const full = await desktopExtras(env)
    assert.equal(full['x-dumate-device-id'], 'dev-123')
    assert.equal(full['x-dumate-channel'], 'official')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 起一个临时环境 + 一个手动 Cookie 账号，mock fetch 按端返回状态 */
async function withAccount(fn) {
  const home = await mkdtemp(join(tmpdir(), 'dm-run-'))
  const dataDir = await mkdtemp(join(tmpdir(), 'dm-data-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home, DUMATE_DATA_DIR: dataDir }
  try {
    await addAccount('dumate', { cookie: 'a=1; bce-user-info="tok"' }, env)
    await fn(env)
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
}

test('DuMate 双端签到：两端都没签时各领一次，积分分开算', async () => {
  await withAccount(async (env) => {
    const today = beijingDayKey()
    const state = {
      web: { hasIssued: false, totalPoints: 8000 },
      desktop: { hasIssued: false, totalPoints: 8000 },
    }
    const posts = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts = {}) => {
      const path = String(url).replace('https://console.bce.baidu.com', '')
      const ct = (opts.headers || {})['x-dumate-client-type']
      if (path === '/api/dumate/points/loginBonus' && opts.method === 'POST') {
        posts.push(ct)
        state[ct].hasIssued = true
        state.web.totalPoints += ct === 'web' ? 200 : 300
        state.desktop.totalPoints = state.web.totalPoints
        return jsonResponse({ success: true, result: true })
      }
      if (path === '/api/dumate/points/loginBonusInfo') {
        return jsonResponse({ success: true, result: { ...state[ct], totalTimes: 37, signInDays: [today] } })
      }
      return jsonResponse({ success: false, message: 'unexpected' }, 404)
    }
    try {
      const r = await createDumateProvider({ env }).run({})
      assert.equal(r.ok, true)
      assert.equal(r.outcome, 'claimed')
      assert.equal(r.points, 500)
      assert.deepEqual(posts, ['web', 'desktop'])
      assert.match(r.message, /网页端 \+200/)
      assert.match(r.message, /客户端 \+300/)
      assert.equal(r.panel.claimable, false)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('DuMate 双端签到：两端都已签 → already_claimed，不再 POST', async () => {
  await withAccount(async (env) => {
    let posts = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts = {}) => {
      if (opts.method === 'POST') { posts += 1; return jsonResponse({ success: true }) }
      return jsonResponse({ success: true, result: info({ hasIssued: true, totalPoints: 8800 }) })
    }
    try {
      const r = await createDumateProvider({ env }).run({})
      assert.equal(r.outcome, 'already_claimed')
      assert.equal(posts, 0)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('DuMate 双端签到：网页端已签、客户端还没签 → 只领客户端', async () => {
  await withAccount(async (env) => {
    const today = beijingDayKey()
    const state = {
      web: { hasIssued: true, totalPoints: 8200 },
      desktop: { hasIssued: false, totalPoints: 8200 },
    }
    const posts = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts = {}) => {
      const path = String(url).replace('https://console.bce.baidu.com', '')
      const ct = (opts.headers || {})['x-dumate-client-type']
      if (path === '/api/dumate/points/loginBonus' && opts.method === 'POST') {
        posts.push(ct)
        state[ct].hasIssued = true
        state.web.totalPoints += 300
        state.desktop.totalPoints = state.web.totalPoints
        return jsonResponse({ success: true, result: true })
      }
      return jsonResponse({ success: true, result: { ...state[ct], totalTimes: 37, signInDays: [today, today] } })
    }
    try {
      const r = await createDumateProvider({ env }).run({})
      assert.equal(r.outcome, 'claimed')
      assert.equal(r.points, 300)
      assert.deepEqual(posts, ['desktop'])
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('DuMate 双端签到：客户端状态读不到但网页端可领 → 先领网页端，不报错', async () => {
  await withAccount(async (env) => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts = {}) => {
      const path = String(url).replace('https://console.bce.baidu.com', '')
      const ct = (opts.headers || {})['x-dumate-client-type']
      if (ct === 'desktop' && opts.method !== 'POST') return jsonResponse({ success: false, message: '服务器内部错误' }, 500)
      if (path === '/api/dumate/points/loginBonus' && opts.method === 'POST') {
        return jsonResponse({ success: true, result: true })
      }
      return jsonResponse({ success: true, result: info({ hasIssued: false, totalPoints: 8000 }) })
    }
    try {
      const r = await createDumateProvider({ env }).run({})
      assert.equal(r.ok, true)
      assert.equal(r.outcome, 'claimed')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

test('DuMate 双端签到：网页端已签但客户端读不到 → 抛错让调度重试，不误标已完成', async () => {
  await withAccount(async (env) => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, opts = {}) => {
      const ct = (opts.headers || {})['x-dumate-client-type']
      if (ct === 'desktop') return jsonResponse({ success: false, message: '服务器内部错误' }, 500)
      return jsonResponse({ success: true, result: info({ hasIssued: true, totalPoints: 8200 }) })
    }
    try {
      const r = await createDumateProvider({ env }).run({})
      assert.equal(r.ok, false)
      assert.equal(r.outcome, 'failed')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})