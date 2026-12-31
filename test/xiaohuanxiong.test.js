// test/xiaohuanxiong.test.js — 商汤小浣熊：Cookie 解析、签到表归一化、签到流程（mock fetch）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  authOf, tokenFromCookie, deviceIdOf, findTodayGrant, findTodayExpire,
  normalizeXhxPanel, describeXhxPanel, createXiaohuanxiongProvider, FREE_DAILY_POINTS, parseDailyPointClaim,
  makeXhxFetch, proxyOf,
} from '../lib/providers/xiaohuanxiong.js'
import { cookieHeaderFrom, looksLoggedIn, chromeExecutable, waitForLogin, waitForDailyClaim, claimCookie } from '../lib/providers/xiaohuanxiong-login.js'
import { addAccount, listAccounts } from '../lib/checkin-secrets.js'
import { beijingDayKey, shiftDayKey } from '../lib/tz.js'
import { createProviders } from '../lib/providers/index.js'
import { loadState, pendingAccounts, providerDoneToday, recordAttempt, saveState } from '../lib/store.js'

// 用「今天」当基准：小浣熊只认北京时间今天那笔 daily_grant，写死日期会过期
const DAY = beijingDayKey()

function grantItem(points, grantAt = `${DAY}T00:05:00+08:00`) {
  return { biz_type: 'daily_grant', points, grant_at: grantAt, expire_at: `${DAY}T23:59:59+08:00`, display_name: '每日积分', source: 'daily' }
}

test('小浣熊：从整条 Cookie 里取 xhx_token（新版）', () => {
  const cookie = 'a=1; xhx_token=abc.def.ghi; b=2'
  assert.equal(tokenFromCookie(cookie), 'abc.def.ghi')
  assert.deepEqual(authOf({ cookie }), { cookie, token: 'abc.def.ghi' })
})

test('小浣熊：旧版 <prefix>raccoon_token 也认', () => {
  const cookie = 'foo=1; sraccoon_token=legacy-token; bar=2'
  assert.equal(tokenFromCookie(cookie), 'legacy-token')
})

test('小浣熊：只给裸 token 时同时塞进 cookie 和 Bearer', () => {
  const auth = authOf({ token: 'tok123' })
  assert.equal(auth.token, 'tok123')
  assert.equal(auth.cookie, 'xhx_token=tok123')
})

test('小浣熊：设备 ID 稳定，同一 token 每次一样', () => {
  const a = deviceIdOf({ token: 't1' }, {})
  const b = deviceIdOf({ token: 't1' }, {})
  assert.equal(a, b)
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.notEqual(a, deviceIdOf({ token: 't2' }, {}))
  assert.equal(deviceIdOf({ token: 't1' }, { device_id: 'given' }), 'given')
})

test('小浣熊：只认北京时间的「今天」那笔 daily_grant', () => {
  const items = [
    grantItem(300, '2026-11-13T00:05:00+08:00'),
    grantItem(300, `${DAY}T00:05:00+08:00`),
  ]
  assert.equal(findTodayGrant(items, DAY).grant_at, `${DAY}T00:05:00+08:00`)
  assert.equal(findTodayGrant(items, '2026-11-12'), null)
  // 美西 11-13 16:00 = 北京 11-14 08:00，算 11-14
  const edge = [grantItem(300, '2026-11-14T00:10:00+08:00')]
  assert.ok(findTodayGrant(edge, '2026-11-14'))
})

test('小浣熊：daily_expire 也能认出来', () => {
  const items = [{ biz_type: 'daily_expire', points: 300, grant_at: `${DAY}T23:59:00+08:00` }]
  assert.ok(findTodayExpire(items, DAY))
  assert.equal(findTodayExpire(items, '2026-11-13'), null)
})

test('小浣熊：签到表归一化——已到账', () => {
  const panel = normalizeXhxPanel({
    balance: { availablePoints: 1200, userCategory: 'toc' },
    bills: [grantItem(300)],
    day: DAY,
  })
  assert.equal(panel.style, 'daily')
  assert.equal(panel.days.length, 1)
  assert.equal(panel.today.status, 3)
  assert.equal(panel.today.points, 300)
  assert.equal(panel.claimable, false)
  assert.equal(panel.claimedDays, 1)
  assert.equal(panel.accountCredits, 1200)
  assert.equal(panel.dailyGrantPoints, 300)
  assert.match(panel.description, /今天已到账/)
})

test('小浣熊：签到表归一化——还没到账', () => {
  const panel = normalizeXhxPanel({ balance: { availablePoints: 0 }, bills: [], day: DAY })
  assert.equal(panel.today.status, 2)
  assert.equal(panel.claimable, true)
  assert.equal(panel.claimedDays, 0)
  assert.match(describeXhxPanel(panel), /还没确认到账/)
  assert.equal(FREE_DAILY_POINTS, 300)
})

test('小浣熊：续期按北京时间跨日判断，缺失或无效的到期时间不推断为已续期', () => {
  const day = '2026-12-31'
  for (const [expire_at, extended] of [
    ['2026-12-31T15:59:59.999Z', false],
    ['2026-12-31T16:00:00Z', true],
    [undefined, null],
    ['invalid', null],
  ]) {
    const bill = { ...grantItem(300, '2026-12-31T00:00:01+08:00'), expire_at }
    const panel = normalizeXhxPanel({ bills: [bill], day })
    assert.equal(panel.extended, extended)
    assert.equal(panel.claimable, false)
  }
})

test('小浣熊：注册表里出现，且是固定北京时区', () => {
  const { list, meta } = createProviders()
  const p = list.find(x => x.id === 'xiaohuanxiong')
  assert.ok(p, '应该注册了 xiaohuanxiong')
  assert.equal(p.name, '商汤小浣熊')
  assert.equal(p.short, '小浣熊')
  assert.equal(p.unit, '积分')
  assert.equal(p.timeZoneMode, 'fixed')
  assert.equal(p.timeZone, 'Asia/Shanghai')
  assert.ok(meta().some(m => m.id === 'xiaohuanxiong'))
})

test('小浣熊：心跳后到账 → claimed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    await addAccount('xiaohuanxiong', { cookie: 'xhx_token=tok', name: '主号' }, env)
    const calls = []
    const origFetch = globalThis.fetch
    let granted = false
    globalThis.fetch = async (url, init = {}) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      calls.push(`${init.method || 'GET'} ${path}`)
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (path.startsWith('/api/web/points/v1/balance')) {
        return json({ code: 0, data: { available_points: granted ? 300 : 0, user_category: 'toc' } })
      }
      if (path.startsWith('/api/web/points/v2/bills')) {
        return json({ code: 0, data: { items: granted ? [grantItem(300)] : [] } })
      }
      if (path.endsWith('/user_info')) return json({ code: 0, data: {} })
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) {
        assert.equal(init.headers['x-client-device-id'].length > 0, true)
        granted = true
        return json({ code: 0, data: {} })
      }
      return json({ code: 404, message: 'not found' }, 404)
    }
    try {
      const provider = createXiaohuanxiongProvider({ env })
      const r = await provider.run({ trigger: 'manual' })
      assert.equal(r.ok, true)
      assert.equal(r.outcome, 'claimed')
      assert.equal(r.points, 300)
      assert.equal(r.provider, 'xiaohuanxiong')
      // 先检查流水和每日状态，心跳已触发到账就不再发 grant。
      assert.deepEqual(calls, [
        'GET /api/web/points/v1/balance',
        'GET /api/web/points/v2/bills?paging.limit=20&type=all',
        'GET /api/web/office/v3/setting_info',
        'GET /api/web/auth/v1/user_info',
        'GET /api/web/points/v1/balance',
        'GET /api/web/points/v2/bills?paging.limit=20&type=all',
        'GET /api/web/office/v3/setting_info',
        'POST /api/web/auth/v1/devices_current_heartbeat',
        'GET /api/web/points/v2/bills?paging.limit=20&type=all',
        'GET /api/web/points/v1/balance',
      ])
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊：已到账就不发心跳 → already_claimed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    await addAccount('xiaohuanxiong', { cookie: 'xhx_token=tok' }, env)
    const calls = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      calls.push(path)
      const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
      if (path.startsWith('/api/web/points/v1/balance')) return json({ code: 0, data: { available_points: 300 } })
      if (path.startsWith('/api/web/points/v2/bills')) return json({ code: 0, data: { items: [grantItem(300)] } })
      return json({ code: 500 })
    }
    try {
      const r = await createXiaohuanxiongProvider({ env }).run({})
      assert.equal(r.outcome, 'already_claimed')
      assert.equal(r.points, 300)
      assert.equal(calls.some(p => p.includes('heartbeat')), false)
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊：401 转成 needs_login（定时器不再退避重试）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    await addAccount('xiaohuanxiong', { cookie: 'xhx_token=expired' }, env)
    const origFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(
      JSON.stringify({ code: 200003, message: 'authorization_verify_error' }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    )
    try {
      const r = await createXiaohuanxiongProvider({ env }).run({})
      assert.equal(r.ok, false)
      assert.equal(r.outcome, 'needs_login')
      assert.equal(r.provider, 'xiaohuanxiong')
      assert.match(r.message, /xhx_token/)
      // 面板读不到签到表时仍然是抛错（面板要显示原因）
      await assert.rejects(
        () => createXiaohuanxiongProvider({ env }).panel(),
        (error) => error.code === 'XHX_NEEDS_LOGIN',
      )
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊：没配凭据时 account 明确说未配置', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    const a = await createXiaohuanxiongProvider({ env }).account()
    assert.equal(a.loggedIn, false)
    assert.equal(a.code, 'XHX_NOT_CONFIGURED')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ── 弹出式登录（浏览器窗口 → CDP 读 cookie） ──

test('小浣熊登录：cookieHeaderFrom 只挑小浣熊域，拼成 Cookie 头', () => {
  const cookies = [
    { domain: '.xiaohuanxiong.com', name: 'xhx_token', value: 'tok-a' },
    { domain: 'xiaohuanxiong.com', name: 'i18nextLng', value: 'zh' },
    { domain: '.google.com', name: 'NID', value: 'nope' },
    { domain: '.notxiaohuanxiong.com.evil.com', name: 'x', value: 'nope' },
  ]
  const header = cookieHeaderFrom(cookies)
  assert.equal(header, 'xhx_token=tok-a; i18nextLng=zh')
  assert.equal(cookieHeaderFrom([]), '')
  assert.equal(cookieHeaderFrom(null), '')
})

test('小浣熊登录：looksLoggedIn 认新版 xhx_token 和旧版 raccoon_token', () => {
  const long = 'x'.repeat(40)
  assert.equal(looksLoggedIn(`a=1; xhx_token=${long}`), true)
  assert.equal(looksLoggedIn(`a=1; raccoon_token=${long}`), true)
  assert.equal(looksLoggedIn(`a=1; abc_raccoon_token=${long}`), true)
  // 短值 / 只有别的 cookie 不算登录成功（避免把游客 token 当成登录态）
  assert.equal(looksLoggedIn('xhx_token=short'), false)
  assert.equal(looksLoggedIn('i18nextLng=zh; INGRESSCOOKIE=abc'), false)
  assert.equal(looksLoggedIn(''), false)
})

test('小浣熊登录：chromeExecutable 在 macOS 上能找到 Chrome', () => {
  if (process.platform !== 'darwin') return
  const exe = chromeExecutable()
  assert.ok(exe === null || /Chrome|Edge|Brave|Chromium/.test(exe))
})

test('小浣熊登录：provider 暴露 loginStart / loginWait / cancelLogin', () => {
  const p = createXiaohuanxiongProvider({})
  for (const name of ['loginStart', 'loginWait', 'cancelLogin']) {
    assert.equal(typeof p[name], 'function', `${name} 应该是函数`)
  }
})

test('小浣熊登录：没有 pending 时 loginWait 明确报错（不会挂住）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    const p = createXiaohuanxiongProvider({ env })
    await assert.rejects(() => p.loginWait({}), (error) => error.code === 'XHX_NO_PENDING_LOGIN')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊登录：cookie 挑出来能直接当凭据用（tokenFromCookie 认自己拼的头）', () => {
  const header = cookieHeaderFrom([
    { domain: '.xiaohuanxiong.com', name: 'xhx_token', value: 'abc.def.ghi' },
  ])
  assert.equal(tokenFromCookie(header), 'abc.def.ghi')
})


// ── 等待登录的轮询逻辑（用假 client，不碰真浏览器） ──

/** 假 CDP client：按顺序吐 cookie 快照，用完就一直重复最后一个 */
function fakeClient(snapshots) {
  let i = 0
  return {
    calls: 0,
    async send(method) {
      assert.equal(method, 'Network.getAllCookies')
      this.calls += 1
      const cookies = snapshots[Math.min(i, snapshots.length - 1)]
      i += 1
      return { cookies }
    },
    close() {},
  }
}

test('小浣熊登录：游客态不算登录，等到真 token 才返回', async () => {
  const guest = [{ domain: '.xiaohuanxiong.com', name: 'raccoon_token', value: 'g'.repeat(64) }]
  const real = [{ domain: '.xiaohuanxiong.com', name: 'xhx_token', value: 'real'.repeat(20) }]
  const client = fakeClient([guest, guest, real])
  const phases = []
  const out = await waitForLogin({
    client,
    timeoutMs: 10_000,
    pollIntervalMs: 1,
    verifyRetryMs: 0,
    // 游客 token 换不出余额 → null；真 token 才给数据
    verify: async (header) => (header.includes('xhx_token=') ? { available_points: 300 } : null),
    nickname: async () => '小浣熊用户',
    onProgress: (p) => phases.push(p.phase),
  })
  assert.equal(out.name, '小浣熊用户')
  assert.equal(out.points, 300)
  assert.equal(out.token, 'real'.repeat(20))
  assert.ok(out.cookie.includes('xhx_token='))
  assert.ok(phases.includes('verifying'))
  assert.equal(phases[phases.length - 1], 'done')
})

test('小浣熊登录：验证失败会按节流重试，不会每轮都打接口', async () => {
  const guest = [{ domain: '.xiaohuanxiong.com', name: 'raccoon_token', value: 'g'.repeat(64) }]
  const client = fakeClient([guest])
  let attempts = 0
  await waitForLogin({
    client,
    timeoutMs: 120,
    pollIntervalMs: 2,
    verifyRetryMs: 1_000,   // 一次都没到 1 秒 → 只该验一次
    verify: async () => { attempts += 1; return null },
    nickname: async () => '',
  }).catch(() => {})
  assert.ok(client.calls > 5, `应该轮询了很多次，实际 ${client.calls}`)
  assert.equal(attempts, 1, `verify 应该只被调 1 次，实际 ${attempts}`)
})

test('小浣熊登录：窗口关掉时报 XHX_WINDOW_CLOSED，不会一直挂着', async () => {
  const client = { async send() { throw new Error('Target closed') }, close() {} }
  await assert.rejects(
    () => waitForLogin({ client, timeoutMs: 5_000, pollIntervalMs: 1, verify: async () => null }),
    (error) => error.code === 'XHX_WINDOW_CLOSED',
  )
})

test('小浣熊登录：取消信号能立刻中止等待', async () => {
  const controller = new AbortController()
  const client = fakeClient([[{ domain: '.xiaohuanxiong.com', name: 'other', value: '1' }]])
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(
    () => waitForLogin({ client, timeoutMs: 30_000, pollIntervalMs: 1, signal: controller.signal }),
    (error) => error.code === 'XHX_LOGIN_ABORTED',
  )
})

test('小浣熊登录：一直没登录就超时', async () => {
  const client = fakeClient([[{ domain: '.xiaohuanxiong.com', name: 'other', value: '1' }]])
  await assert.rejects(
    () => waitForLogin({ client, timeoutMs: 60, pollIntervalMs: 5, verify: async () => null }),
    (error) => error.code === 'XHX_LOGIN_TIMEOUT',
  )
})

test('小浣熊登录：拿到 token 后写进凭据、同一个号重复登录不重复建号', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    let round = 0
    const loginRun = async () => {
      round += 1
      return { cookie: `xhx_token=tok-${'x'.repeat(40)}`, token: `tok-${'x'.repeat(40)}`, name: '小浣熊主号', points: 300 }
    }
    const p = createXiaohuanxiongProvider({ env, loginRun })

    const first = await p.loginStart({})
    assert.equal(first.mode, 'browser-window')
    assert.equal(first.userCode, '')
    const r1 = await p.loginWait({})
    assert.equal(r1.ok, true)
    assert.equal(r1.account, '小浣熊主号')
    assert.equal(r1.points, 300)

    // 同一次登录只能认领一次，再问就是「没有正在进行的登录」
    await assert.rejects(() => p.loginWait({}), (e) => e.code === 'XHX_NO_PENDING_LOGIN')

    // 同一个 token 再登一次 → 还是 1 个账号（覆盖，不新增）
    await p.loginStart({})
    await p.loginWait({})
    const list = await listAccounts('xiaohuanxiong', env)
    assert.equal(list.length, 1, `应该只有 1 个账号，实际 ${list.length}`)
    assert.equal(list[0].name, '小浣熊主号')
    assert.ok(list[0].cookie.includes('xhx_token='))
    assert.equal(round, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊登录：浏览器启动失败时 loginWait 把错误抛给面板', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    const loginRun = async () => {
      throw Object.assign(new Error('浏览器没能启动调试端口'), { code: 'XHX_CDP_UNREACHABLE' })
    }
    const p = createXiaohuanxiongProvider({ env, loginRun })
    await p.loginStart({})
    await assert.rejects(() => p.loginWait({}), (e) => e.code === 'XHX_CDP_UNREACHABLE')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊登录：轮询模式下「还没好」返回 pending，不是失败', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  try {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const loginRun = async () => { await gate; return { cookie: 'xhx_token=' + 'y'.repeat(40), token: 'y'.repeat(40), name: '慢号' } }
    const p = createXiaohuanxiongProvider({ env, loginRun })
    await p.loginStart({})
    const r = await p.loginWait({ poll: true, timeoutMs: 120 })
    assert.equal(r.ok, false)
    assert.equal(r.pending, true)
    assert.equal(r.code, 'XHX_STILL_WAITING')
    // 用户后来登上了 → 下一轮轮询拿到成功
    release()
    const ok = await p.loginWait({ poll: true, timeoutMs: 5000 })
    assert.equal(ok.ok, true)
    assert.equal(ok.account, '慢号')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('小浣熊登录：轮询到窗口关闭立刻报错（不会挂到超时）', async () => {
  // 用户点窗口右上角关闭 → CDP socket 静默断开。waitForLogin 必须马上知道，
  // 不能等 5 分钟超时（那就是「卡住」的体感）。
  let closed = false
  const client = {
    async send() {
      if (closed) throw Object.assign(new Error('登录窗口被关掉了'), { code: 'XHX_WINDOW_CLOSED' })
      return { cookies: [{ domain: '.xiaohuanxiong.com', name: 'other', value: '1' }] }
    },
    close() {},
  }
  const p = waitForLogin({ client, timeoutMs: 30_000, pollIntervalMs: 5, verify: async () => null })
  setTimeout(() => { closed = true }, 20)
  const started = Date.now()
  await assert.rejects(p, (error) => error.code === 'XHX_WINDOW_CLOSED')
  assert.ok(Date.now() - started < 3_000, '应该在窗口关掉后马上返回')
})

// ── 两步领取：setting_info 激活会话 + points/grant 领积分（#8） ──

/** 起一个带账号的临时环境；mock fetch 由 handler 决定返回 */
async function withXhxAccount(account, fn) {
  const home = await mkdtemp(join(tmpdir(), 'xhx-'))
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home }
  const origFetch = globalThis.fetch
  try {
    await addAccount('xiaohuanxiong', account, env)
    await fn({ env, setFetch: (fnFetch) => { globalThis.fetch = fnFetch } })
  } finally {
    globalThis.fetch = origFetch
    await rm(home, { recursive: true, force: true })
  }
}

function xhxJson(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('小浣熊：parseDailyPointClaim 解析 setting_info 的 daily_point_claim', () => {
  const claimed = parseDailyPointClaim({ json: { code: 0, data: { daily_point_claim: { enabled: true, status: 'claimed', points: 300 } } } })
  assert.deepEqual(claimed, { enabled: true, status: 'claimed', points: 300, claimed: true })
  const open = parseDailyPointClaim({ json: { code: 0, data: { daily_point_claim: { enabled: true, status: 'available', points: 300 } } } })
  assert.equal(open.claimed, false)
  assert.equal(parseDailyPointClaim({ json: { code: 0, data: {} } }), null)
  assert.equal(parseDailyPointClaim(null), null)
})

test('小浣熊：心跳没触发到账时走 setting_info + points/grant 两步领取', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok', name: '主号' }, async ({ env, setFetch }) => {
    let granted = false
    const calls = []
    const seen = {}
    setFetch(async (url, init = {}) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      const method = init.method || 'GET'
      calls.push(`${method} ${path}`)
      if (path.startsWith('/api/web/points/v1/balance')) {
        return xhxJson({ code: 0, data: { available_points: granted ? 300 : 0, user_category: 'toc' } })
      }
      if (path.startsWith('/api/web/points/v2/bills')) {
        return xhxJson({ code: 0, data: { items: granted ? [grantItem(300)] : [] } })
      }
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) {
        return xhxJson({ code: 0, data: {} }) // 心跳不再触发发放
      }
      if (path === '/api/web/office/v3/setting_info') {
        seen.settingHeaders = init.headers
        return xhxJson({ code: 0, data: { daily_point_claim: { enabled: true, status: 'available', points: 300 } } })
      }
      if (path === '/api/web/desktop/v1/login/points/grant') {
        seen.grantHeaders = init.headers
        seen.grantBody = init.body
        assert.equal(method, 'POST')
        granted = true
        return xhxJson({ code: 0, data: { granted: true, popup: { points: 300 } } })
      }
      return xhxJson({ code: 404, message: 'not found' }, 404)
    })

    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run({ trigger: 'manual' })
    assert.equal(r.ok, true)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 300)
    // 两步顺序：setting_info 先于 grant
    const iSetting = calls.indexOf('GET /api/web/office/v3/setting_info')
    const iGrant = calls.indexOf('POST /api/web/desktop/v1/login/points/grant')
    assert.ok(iSetting >= 0 && iGrant > iSetting, `调用顺序不对：${calls.join(' | ')}`)
    // 头：setting 报 web 平台，grant 报桌面平台，都带 v 版本头和设备 ID，个人号不带 X-Org-Code
    assert.equal(seen.settingHeaders['x-client-platform'], 'web')
    assert.equal(seen.grantHeaders['x-client-platform'], 'desktop-windows')
    assert.match(seen.settingHeaders['x-client-version'], /^v\d+/)
    assert.match(seen.grantHeaders['x-client-version'], /^v\d+/)
    assert.ok(seen.grantHeaders['x-client-device-id'])
    assert.equal(seen.grantHeaders['x-org-code'], undefined)
    assert.equal(seen.grantBody, '{}')
  })
})

test('小浣熊：团队号走 org 的 setting_info 路径并带 X-Org-Code', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok', org_code: 'org-42' }, async ({ env, setFetch }) => {
    let granted = false
    const paths = []
    const orgs = []
    setFetch(async (url, init = {}) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      paths.push(path)
      if (path.startsWith('/api/web/points/') || path.endsWith('/user_info')) orgs.push(init.headers['x-org-code'])
      if (path.endsWith('/user_info')) return xhxJson({ code: 0, data: {} })
      if (path.startsWith('/api/web/points/v1/balance')) return xhxJson({ code: 0, data: { available_points: granted ? 300 : 0 } })
      if (path.startsWith('/api/web/points/v2/bills')) return xhxJson({ code: 0, data: { items: granted ? [grantItem(300)] : [] } })
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/org/user/office/v1/setting_info') {
        orgs.push(init.headers['x-org-code'])
        return xhxJson({ code: 0, data: { daily_point_claim: { enabled: true, status: 'available', points: 300 } } })
      }
      if (path === '/api/web/desktop/v1/login/points/grant') {
        orgs.push(init.headers['x-org-code'])
        granted = true
        return xhxJson({ code: 0, data: { granted: true, popup: { points: 300 } } })
      }
      return xhxJson({ code: 404, message: 'not found' }, 404)
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run({})
    assert.equal(r.outcome, 'claimed')
    assert.ok(paths.includes('/api/web/org/user/office/v1/setting_info'))
    assert.ok(paths.includes('/api/web/auth/v1/user_info'))
    assert.ok(paths.includes('/api/web/desktop/v1/login/points/grant'))
    assert.ok(orgs.every(org => org === 'org-42'))
  })
})

test('小浣熊：setting_info 500 不阻断 grant，grant 成功仍算 claimed', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    let granted = false
    let grantCalled = false
    setFetch(async (url, init = {}) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      if (path.startsWith('/api/web/points/v1/balance')) return xhxJson({ code: 0, data: { available_points: granted ? 300 : 0 } })
      if (path.startsWith('/api/web/points/v2/bills')) return xhxJson({ code: 0, data: { items: granted ? [grantItem(300)] : [] } })
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/office/v3/setting_info') return xhxJson({ code: 500, message: 'boom' }, 500)
      if (path === '/api/web/desktop/v1/login/points/grant') {
        grantCalled = true
        granted = true
        return xhxJson({ code: 0, data: { granted: true, popup: { points: 300 } } })
      }
      return xhxJson({ code: 404 }, 404)
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run({})
    assert.equal(grantCalled, true)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 300)
  })
})

test('小浣熊：流水未刷新但 setting_info 已确认领取，签到和 dry-run 都不重复领取', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    const state = mockDailyClaim(setFetch)
    state.status = 'claimed'
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    const dry = await provider.run({ dryRun: true })
    assert.equal(dry.outcome, 'dry-run')
    assert.equal(dry.panel.claimable, false)
    const r = await provider.run()
    assert.equal(r.ok, true)
    assert.equal(r.outcome, 'already_claimed')
    assert.equal(r.points, 300)
    assert.equal(r.panel.claimable, false)
    assert.deepEqual(state.posts, [])
  })
})

// #10：桌面端 grant 回包、每日领取状态、余额和流水可以不同步。
function mockDailyClaim(setFetch, { data = { granted: false }, after = {}, onRead, onLogin } = {}) {
  const state = { credits: 13569, status: 'claimable', bills: [], grants: 0, posts: [], logins: 0 }
  setFetch(async (url, init) => {
    const path = new URL(url).pathname
    if (init.method === 'POST') state.posts.push(path)
    else onRead?.(state, path, init)
    if (path === '/api/web/auth/v1/user_info') {
      state.logins++
      return onLogin?.(state, init) ?? xhxJson({ code: 0, data: {} })
    }
    if (path.endsWith('/balance')) return xhxJson({ code: 0, data: { available_points: state.credits, user_category: 'toc' } })
    if (path.endsWith('/bills')) return xhxJson({ code: 0, data: { items: state.bills } })
    if (path.endsWith('/devices_current_heartbeat')) return xhxJson({ code: 0, data: {} })
    if (path.endsWith('/setting_info')) {
      if (state.settingError) return xhxJson({ code: state.settingError }, state.settingError)
      return xhxJson({ code: 0, data: { daily_point_claim: { enabled: true, status: state.status, points: 300 } } })
    }
    if (path.endsWith('/points/grant')) {
      state.grants++
      Object.assign(state, after)
      return xhxJson({ code: 0, data })
    }
    return xhxJson({ code: 404 }, 404)
  })
  return state
}

test('小浣熊：user_info 登录后新到账，跳过心跳和桌面领取', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    let request
    const state = mockDailyClaim(setFetch, {
      onLogin(state, init) {
        request = init
        state.credits += 300
        state.bills = [grantItem(300)]
      },
    })
    const provider = createXiaohuanxiongProvider({ env })
    await provider.panel()
    await provider.run({ dryRun: true })
    assert.equal(state.logins, 0)
    const r = await provider.run()
    assert.equal(state.logins, 1)
    assert.equal(request.method, 'GET')
    assert.equal(request.headers.authorization, 'Bearer tok')
    assert.equal(request.body, undefined)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 300)
    assert.equal(r.panel.accountCredits, 13869)
    assert.deepEqual(state.posts, [])
  })
})

test('小浣熊：user_info 后仅领取状态更新，也无需再次领取', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const state = mockDailyClaim(setFetch, {
      onLogin(state) {
        state.status = 'claimed'
        state.credits += 300
      },
    })
    const r = await createXiaohuanxiongProvider({ env }).run()
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.panel.accountCredits, 13869)
    assert.deepEqual(state.posts, [])
  })
})

test('小浣熊：兼容 dsh-model 的 xhx_token、bills 和 amount 字段，优先使用可用余额', async () => {
  await withXhxAccount({ xhx_token: 'tok' }, async ({ env, setFetch }) => {
    const bill = { ...grantItem(undefined), amount: -300 }
    for (const data of [{ bills: [bill] }, [bill]]) {
      let bearer
      setFetch(async (url, init) => {
        const path = new URL(url).pathname
        if (path.endsWith('/balance')) {
          return xhxJson({ data: bearer ? { total: 14000, available_points: 13869 } : { total: 13569 } })
        }
        if (path.endsWith('/bills')) return xhxJson({ data: bearer ? data : [] })
        if (path.endsWith('/user_info')) {
          bearer = init.headers.authorization
          return xhxJson({ code: 0 })
        }
        return xhxJson({ code: 404 }, 404)
      })
      const provider = createXiaohuanxiongProvider({ env })
      assert.equal((await provider.panel()).accountCredits, 13569)
      const r = await provider.run()
      assert.equal(bearer, 'Bearer tok')
      assert.equal(r.outcome, 'claimed')
      assert.equal(r.points, 300)
      assert.equal(r.panel.accountCredits, 13869)
    }
  })
})

test('小浣熊：已有 300 分只延长有效期，保留真实余额且不记新增积分', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const expireAt = `${shiftDayKey(DAY, 6)}T23:59:59+08:00`
    const state = mockDailyClaim(setFetch, {
      onLogin(state) { state.bills[0].expire_at = expireAt },
    })
    state.bills = [grantItem(300)]
    const provider = createXiaohuanxiongProvider({ env })
    const dry = await provider.run({ dryRun: true })
    assert.equal(dry.panel.extended, false)
    assert.equal(state.logins, 0)
    const r = await provider.run()
    assert.equal(r.outcome, 'already_claimed')
    assert.equal(r.points, 0)
    assert.equal(r.panel.dailyGrantPoints, 300)
    assert.equal(r.panel.accountCredits, 13569)
    assert.equal(r.panel.expireAt, expireAt)
    assert.equal(r.panel.extended, true)
    assert.match(r.message, /续期|延长/)
    assert.doesNotMatch(r.message, /\+300/)
    await recordAttempt('xiaohuanxiong', r, env)
    assert.equal((await loadState(env)).providers.xiaohuanxiong.totalPoints, 0)
    assert.equal((await provider.run()).outcome, 'already_claimed')
    assert.equal(state.logins, 1, '已续期的流水无需再激活')
    assert.deepEqual(state.posts, [])
  })
})

test('小浣熊：user_info 登录失效停止领取，临时故障仍走心跳和桌面领取', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    for (const status of [401, 403, 200, 500]) {
      const state = mockDailyClaim(setFetch, {
        onLogin: () => status === 200
          ? xhxJson({ biz_code: '1001', msg: 'token expired private-response' })
          : xhxJson({ code: status, message: 'private-response' }, status),
        data: { granted: true },
        after: { bills: [grantItem(300)], credits: 13869 },
      })
      const r = await provider.run()
      assert.equal(state.logins, 1)
      assert.doesNotMatch(r.message, /private-response/)
      if (status === 500) {
        assert.equal(r.outcome, 'claimed')
        assert.deepEqual(state.posts, ['/api/web/auth/v1/devices_current_heartbeat', '/api/web/desktop/v1/login/points/grant'])
      } else {
        assert.equal(r.outcome, 'needs_login')
        assert.deepEqual(state.posts, [])
      }
    }
  })
})

test('小浣熊 #10：granted:false、余额不变且仍可领，不记已签，网页领取后再查才算已领', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    const state = mockDailyClaim(setFetch)
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    const before = await provider.run({ dryRun: true })
    assert.equal(before.panel.accountCredits, 13569)
    assert.equal(before.panel.claimable, true)
    assert.equal(state.grants, 0)
    const r = await provider.run()
    assert.equal(state.grants, 1)
    assert.equal(r.outcome, 'not_yet')
    assert.equal(r.points, 0)
    assert.equal(r.panel.claimable, true)
    assert.equal(r.panel.today.status, 2)
    assert.equal(r.panel.claimedDays, 0)
    assert.equal(r.panel.totalPoints, 0)
    assert.equal(r.panel.dailyGrantPoints, 0)
    assert.equal(r.panel.accountCredits, 13569)
    assert.equal(r.panel.userCategory, 'toc')
    assert.doesNotMatch(r.panel.description, /已到账|自动发/)
    assert.match(r.message, /网页.*领取积分/)
    assert.deepEqual((await provider.run({ dryRun: true })).panel, r.panel)
    await recordAttempt('xiaohuanxiong', r, env)
    const st = await loadState(env)
    assert.equal(providerDoneToday(st, 'xiaohuanxiong'), false)
    assert.deepEqual(st.providers.xiaohuanxiong.days, {})

    Object.assign(state, { credits: 13869, status: 'claimed', bills: [grantItem(300)] })
    const confirmed = await provider.run()
    assert.equal(confirmed.outcome, 'already_claimed')
    assert.equal(confirmed.panel.accountCredits, 13869)
    assert.equal(confirmed.panel.claimable, false)
    assert.equal(confirmed.panel.expireAt, state.bills[0].expire_at)
    assert.equal(state.grants, 1)
  })
})

test('小浣熊 #10：grant 后重新查到 claimed，即使流水延迟也能确认到账', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    mockDailyClaim(setFetch, { after: { status: 'claimed', credits: 13869 } })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run()
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 300)
    assert.equal(r.panel.accountCredits, 13869)
    assert.equal(r.panel.claimable, false)
  })
})

test('小浣熊 #10：升级当天复核旧版的已领记录，保留历史和已核实的领取', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const yesterday = shiftDayKey(DAY, -1)
    const days = {
      [yesterday]: { day: yesterday, outcome: 'already_claimed', points: 300 },
      [DAY]: { day: DAY, outcome: 'already_claimed', points: 300 },
    }
    const id = 'xiaohuanxiong'
    await saveState({ providers: { [id]: { days } } }, env)
    assert.equal(providerDoneToday(await loadState(env), id), false)
    const state = mockDailyClaim(setFetch)
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    await recordAttempt(id, await provider.run(), env)
    const st = await loadState(env)
    assert.deepEqual(st.providers[id].days, { [yesterday]: days[yesterday] })
    assert.equal(st.providers[id].streak, 1)
    state.status = 'claimed'
    await recordAttempt(id, await provider.run(), env)
    assert.equal(providerDoneToday(await loadState(env), id), true)
  })
})

test('小浣熊 #10：grant 缺字段、非布尔值或 granted:true 但仍未到账，都不虚构积分', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    for (const data of [{}, { granted: 'false' }, { granted: true, popup: { points: 300 } }]) {
      mockDailyClaim(setFetch, { data })
      const r = await provider.run()
      assert.equal(r.outcome, 'not_yet')
      assert.equal(r.points, 0)
      assert.equal(r.panel.claimable, true)
      assert.equal(r.panel.totalPoints, 0)
    }
  })
})

test('小浣熊 #10：领后复查 401 提示重新登录，服务异常不记成功', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    const provider = createXiaohuanxiongProvider({ env, grantRetryMs: 0 })
    for (const [settingError, outcome] of [[401, 'needs_login'], [500, 'not_yet']]) {
      mockDailyClaim(setFetch, { after: { settingError } })
      const r = await provider.run()
      assert.equal(r.outcome, outcome)
      assert.equal(r.points, 0)
    }
  })
})

test('小浣熊 #10：granted:true 后流水延迟，只复查不重复领取，采用实际到账的分值', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env, setFetch }) => {
    let checks = 0
    const state = mockDailyClaim(setFetch, {
      data: { granted: true, popup: { points: 300 } },
      onRead(state, path) {
        if (state.grants && path.endsWith('/balance') && ++checks === 2) {
          state.bills = [grantItem(500)]
          state.credits += 500
        }
      },
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run()
    assert.equal(state.grants, 1)
    assert.equal(checks, 2)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 500)
    assert.equal(r.panel.accountCredits, 14069)
  })
})

test('小浣熊 #10：领后读余额断网不拼接旧面板，日志只记录 grant 状态', async () => {
  await withXhxAccount({ token: 'private-token' }, async ({ env, setFetch }) => {
    const logs = []
    mockDailyClaim(setFetch, {
      data: { granted: false, detail: 'private-response' },
      onRead(state, path) {
        if (state.grants && path.endsWith('/balance')) throw new Error('offline')
      },
    })
    const r = await createXiaohuanxiongProvider({ env, log: msg => logs.push(msg) }).run()
    assert.equal(r.outcome, 'not_yet')
    assert.equal(r.points, 0)
    assert.equal(r.panel, null)
    assert.match(logs.join(' '), /code=0 granted=false/)
    assert.doesNotMatch(logs.join(' '), /private-token|private-response/)
  })
})

test('小浣熊 #10：一个账号已领，另一个未到账仍需重试', async () => {
  await withXhxAccount({ token: 'tok', name: '主号' }, async ({ env, setFetch }) => {
    await addAccount('xiaohuanxiong', { token: 'tok2', name: '小号' }, env)
    mockDailyClaim(setFetch, {
      onRead(state, path, init) {
        state.bills = init.headers.authorization === 'Bearer tok' ? [grantItem(300)] : []
      },
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run()
    await recordAttempt('xiaohuanxiong', r, env)
    const st = await loadState(env)
    assert.deepEqual(pendingAccounts(st, 'xiaohuanxiong').map(a => a.label), ['小号'])
    assert.equal(providerDoneToday(st, 'xiaohuanxiong'), false)
  })
})

test('小浣熊：grant 返回 401 转成 needs_login', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    setFetch(async (url) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      if (path.startsWith('/api/web/points/v1/balance')) return xhxJson({ code: 0, data: { available_points: 0 } })
      if (path.startsWith('/api/web/points/v2/bills')) return xhxJson({ code: 0, data: { items: [] } })
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/office/v3/setting_info') return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/desktop/v1/login/points/grant') return xhxJson({ code: 200003, message: 'authorization_verify_error' }, 401)
      return xhxJson({ code: 404 }, 404)
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run({})
    assert.equal(r.ok, false)
    assert.equal(r.outcome, 'needs_login')
    assert.match(r.message, /xhx_token/)
  })
})

test('小浣熊：grant 5xx / 网络失败按 not_yet 稍后重试', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    setFetch(async (url) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      if (path.startsWith('/api/web/points/v1/balance')) return xhxJson({ code: 0, data: { available_points: 0 } })
      if (path.startsWith('/api/web/points/v2/bills')) return xhxJson({ code: 0, data: { items: [] } })
      if (path.startsWith('/api/web/auth/v1/devices_current_heartbeat')) return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/office/v3/setting_info') return xhxJson({ code: 0, data: {} })
      if (path === '/api/web/desktop/v1/login/points/grant') return xhxJson({ code: 500, message: 'internal error' }, 500)
      return xhxJson({ code: 404 }, 404)
    })
    const r = await createXiaohuanxiongProvider({ env, grantRetryMs: 0 }).run({})
    assert.equal(r.ok, true)
    assert.equal(r.outcome, 'not_yet')
    assert.match(r.message, /稍后再试/)
  })
})

test('小浣熊：面板读流水为空时用 setting_info 的 daily_point_claim 显示已领', async () => {
  await withXhxAccount({ cookie: 'xhx_token=tok' }, async ({ env, setFetch }) => {
    setFetch(async (url) => {
      const path = String(url).replace('https://xiaohuanxiong.com', '')
      if (path.startsWith('/api/web/points/v1/balance')) return xhxJson({ code: 0, data: { available_points: 13869, user_category: 'toc' } })
      if (path.startsWith('/api/web/points/v2/bills')) return xhxJson({ code: 0, data: { items: [] } })
      if (path === '/api/web/office/v3/setting_info') {
        return xhxJson({ code: 0, data: { daily_point_claim: { enabled: true, status: 'claimed', points: 300 }, available_points: 13869 } })
      }
      return xhxJson({ code: 404 }, 404)
    })
    const panel = await createXiaohuanxiongProvider({ env }).panel()
    assert.equal(panel.claimable, false)
    assert.equal(panel.today.status, 3)
    assert.equal(panel.dailyGrantPoints, 300)
    assert.equal(panel.accountCredits, 13869)
  })
})

// ── 网页人工验证领取：插件不绕过验证码，只负责注入登录态并确认到账 ──

test('小浣熊：网页领取等待到账，忽略临时接口异常，窗口关闭立即停止', async () => {
  let calls = 0
  const pending = normalizeXhxPanel({ balance: { availablePoints: 10800 }, bills: [] })
  const claimed = normalizeXhxPanel({ balance: { availablePoints: 11100 }, bills: [grantItem(300)] })
  const panel = await waitForDailyClaim({
    client: { send: async () => ({ result: { value: 1 } }) },
    pollIntervalMs: 1,
    verify: async () => {
      calls += 1
      if (calls === 1) return pending
      if (calls === 2) throw Object.assign(new Error('temporary'), { code: 'XHX_HTTP_ERROR' })
      return claimed
    },
  })
  assert.equal(calls, 3)
  assert.equal(panel.claimable, false)
  assert.equal(panel.dailyGrantPoints, 300)

  await assert.rejects(waitForDailyClaim({
    client: { send: async () => { throw new Error('closed') } },
    verify: async () => pending,
  }), { code: 'XHX_WINDOW_CLOSED' })
})

test('小浣熊：网页领取用当前账号打开专用窗口，轮询到账后返回 claimed 结果', async () => {
  await withXhxAccount({ token: 'tok-web', name: '主号' }, async ({ env }) => {
    let options
    let resolvePanel
    const provider = createXiaohuanxiongProvider({
      env,
      claimRun: async (opts) => {
        options = opts
        return await new Promise((resolve, reject) => {
          resolvePanel = resolve
          opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('领取已取消'), { code: 'XHX_CLAIM_ABORTED' })))
        })
      },
    })
    const started = await provider.claimStart({ executable: '/fake/chrome', timeoutMs: 30_000 })
    assert.equal(started.opened, true)
    assert.equal(options.token, 'tok-web')
    assert.equal(options.executable, '/fake/chrome')
    assert.match(options.profileDir, /browser[\\/]xiaohuanxiong$/)
    const pending = await provider.claimWait({ poll: true, timeoutMs: 5 })
    assert.equal(pending.pending, true)
    assert.equal(pending.code, 'XHX_CLAIM_STILL_WAITING')
    resolvePanel(normalizeXhxPanel({ balance: { availablePoints: 11100 }, bills: [grantItem(300)] }))
    const r = await provider.claimWait({ timeoutMs: 100 })
    assert.equal(r.ok, true)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 300)
    assert.equal(r.panel.claimable, false)
    await assert.rejects(provider.claimWait(), { code: 'XHX_NO_PENDING_CLAIM' })
  })
})

test('小浣熊：网页领取可取消，取消信号会传给浏览器窗口', async () => {
  await withXhxAccount({ token: 'tok-web' }, async ({ env }) => {
    let signal
    const provider = createXiaohuanxiongProvider({
      env,
      claimRun: async (opts) => {
        signal = opts.signal
        return await new Promise(() => {})
      },
    })
    await provider.claimStart({ executable: '/fake/chrome' })
    assert.equal(signal.aborted, false)
    provider.cancelClaim()
    assert.equal(signal.aborted, true)
    await assert.rejects(provider.claimWait(), { code: 'XHX_NO_PENDING_CLAIM' })
  })
})

test('小浣熊：网页领取写入的登录 cookie 必须可被页面 JS 读取（非 httpOnly）', () => {
  const c = claimCookie('tok-web')
  assert.equal(c.name, 'xhx_token')
  assert.equal(c.value, 'tok-web')
  assert.equal(c.url, 'https://xiaohuanxiong.com/')
  assert.equal(c.secure, true)
  assert.equal(c.httpOnly, false)
})

// ── 代理出口：VPS 出口 IP 被站点 WAF 拦截时，可显式配置 HTTP/HTTPS 代理 ──

test('小浣熊：代理配置优先用账号设置，其次环境变量，拒绝无效地址', () => {
  assert.equal(proxyOf({ proxy: ' http://a:1 ' }, { DSH_CHECKIN_ALL_XHX_PROXY: 'http://b:2' }), 'http://a:1')
  assert.equal(proxyOf({}, { DSH_CHECKIN_ALL_XHX_PROXY: ' http://b:2 ' }), 'http://b:2')
  assert.equal(proxyOf({}, {}), '')
  assert.throws(() => makeXhxFetch('not a url'), (e) => e.code === 'XHX_BAD_PROXY')
  assert.throws(() => makeXhxFetch('socks5://127.0.0.1:1080'), (e) => e.code === 'XHX_BAD_PROXY')
})

test('小浣熊：配置 HTTP 代理后请求实际通过 CONNECT 隧道转发', async (t) => {
  const http = await import('node:http')
  const net = await import('node:net')
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url }))
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  let tunnels = 0
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url)
    const upstream = http.request({
      hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: req.method, headers: req.headers,
    }, (up) => { res.writeHead(up.statusCode, up.headers); up.pipe(res) })
    req.pipe(upstream)
  })
  proxy.on('connect', (req, clientSocket, head) => {
    tunnels += 1
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    proxy.closeAllConnections?.()
    target.closeAllConnections?.()
    proxy.close()
    target.close()
  })
  const fetchImpl = makeXhxFetch(`http://127.0.0.1:${proxy.address().port}`)
  const response = await fetchImpl(`http://127.0.0.1:${target.address().port}/ping`, { signal: AbortSignal.timeout(3_000) })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, path: '/ping' })
  assert.equal(tunnels, 1)
})

test('小浣熊：环境变量代理无效时明确报 XHX_BAD_PROXY', async () => {
  await withXhxAccount({ token: 'tok' }, async ({ env }) => {
    env.DSH_CHECKIN_ALL_XHX_PROXY = 'socks5://127.0.0.1:1080'
    const provider = createXiaohuanxiongProvider({ env })
    await assert.rejects(provider.run(), { code: 'XHX_BAD_PROXY' })
    await assert.rejects(provider.panel(), { code: 'XHX_BAD_PROXY' })
  })
})
