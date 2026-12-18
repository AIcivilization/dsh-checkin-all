// test/lobsterai.test.js — 有道 LobsterAI 每日签到：接口协议、令牌续期、本地桌面端读取、登录回调
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

import {
  createLobsteraiProvider, loadAccounts, readLocalLogin, detectClientVersion, lobsteraiDbPath,
  jwtPayload, LOBSTERAI_CODES, LobsteraiError,
} from '../lib/providers/lobsterai.js'
import { createHandler } from '../lib/server.js'
import {
  appendLoginParams, buildLoginUrl, exchangeAuthCode, refreshAccessToken, startLoginCallback,
  newIdempotencyKey, parseCallbackInput, LOBSTERAI_PORTAL_LOGIN,
} from '../lib/providers/lobsterai-login.js'
import { addAccount, listAccounts, loadSecrets } from '../lib/checkin-secrets.js'

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

function fakeJwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}

const DAY = Math.floor(Date.now() / 1000)
const ACCESS = fakeJwt({ sub: 210138, yid: 'yid-1', type: 'access', iat: DAY, exp: DAY + 30 * 86400 })
const REFRESH = fakeJwt({ sub: 210138, type: 'refresh', iat: DAY, exp: DAY + 180 * 86400 })
const ACCESS2 = fakeJwt({ sub: 210138, yid: 'yid-1', type: 'access', iat: DAY + 10, exp: DAY + 40 * 86400 })
const REFRESH2 = fakeJwt({ sub: 210138, type: 'refresh', iat: DAY + 10, exp: DAY + 190 * 86400 })

const ACTIVITY = { activityCode: 'daily-check-in-evergreen-prod-20260814', configRevision: 1, timezone: 'Asia/Shanghai', rewardCredits: 100 }

function slotOk() {
  return { code: 0, message: 'ok', data: { slotState: 'available', activity: ACTIVITY } }
}

function ctxOk(state = {}, over = {}) {
  return {
    code: 0,
    message: 'ok',
    data: {
      lifecycleState: 'active',
      authenticated: true,
      configRevision: 1,
      actions: ['check_in'],
      state: { claimedToday: false, completed: false, rewardCredits: 100, claimedDays: 3, claimedCredits: 300, ...state },
      ...over,
    },
  }
}

function claimOk(extra = {}) {
  return {
    code: 0,
    message: 'ok',
    data: { replayed: false, result: { creditsGranted: 100, claimedAt: '2026-12-18T02:00:00Z', ...extra }, context: { state: { claimedToday: true, claimedDays: 4 } } },
  }
}

async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), 'lobsterai-test-'))
  const home = join(dir, 'home')
  const dataDir = join(dir, 'no-app-data')
  await mkdir(home, { recursive: true })
  const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home, LOBSTERAI_DATA_DIR: dataDir, LOBSTERAI_VERSION: '2026.12.17' }
  return { dir, env, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** 按 URL 分发的假 fetch，记录每次请求 */
function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    const method = (init.method || 'GET').toUpperCase()
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ url: u, method, body, headers: init.headers || {} })
    for (const [pattern, handler] of routes) {
      if (pattern.test(u)) return handler({ url: u, method, body, headers: init.headers || {}, calls })
    }
    return jsonResponse({ code: 404, message: `no route: ${u}` }, 404)
  }
  impl.calls = calls
  return impl
}

// ── 登录辅助 ──

test('LobsterAI：门户登录参数拼在 # 后面的查询串里', () => {
  const url = appendLoginParams(LOBSTERAI_PORTAL_LOGIN, { source: 'electron', state: 'abc' })
  assert.ok(url.startsWith('https://lobsterai.youdao.com/portal#/login?'), url)
  const hashQuery = new URLSearchParams(url.split('#')[1].split('?')[1])
  assert.equal(hashQuery.get('source'), 'electron')
  assert.equal(hashQuery.get('state'), 'abc')
})

test('LobsterAI：登录地址带 redirect_uri（含 return_to）和 state', () => {
  const url = buildLoginUrl('http://127.0.0.1:12345/auth/callback', 'st-1')
  const q = new URLSearchParams(url.split('#')[1].split('?')[1])
  assert.equal(q.get('state'), 'st-1')
  assert.equal(q.get('source'), 'electron')
  const redirect = new URL(q.get('redirect_uri'))
  assert.equal(redirect.origin, 'http://127.0.0.1:12345')
  assert.equal(redirect.pathname, '/auth/callback')
  assert.match(redirect.searchParams.get('return_to'), /lobsterai\.youdao\.com\/portal#\/login\?/)
})

test('LobsterAI：本地回调 state 不匹配会拒绝，正确 state 带回授权码', async () => {
  const cb = await startLoginCallback({ timeoutMs: 5000 })
  assert.match(cb.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
  const base = cb.redirectUri
  // 缺 code
  let r = await fetch(`${base}?state=${encodeURIComponent(cb.state)}`)
  assert.equal(r.status, 400)
  await assert.rejects(cb.done, (e) => e.code === 'LOBSTERAI_LOGIN_STATE')

  const cb2 = await startLoginCallback({ timeoutMs: 5000 })
  r = await fetch(`${cb2.redirectUri}?code=abc&state=wrong`)
  assert.equal(r.status, 400)
  await assert.rejects(cb2.done, (e) => e.code === 'LOBSTERAI_LOGIN_STATE')
  await cb2.close()

  const cb3 = await startLoginCallback({ timeoutMs: 5000 })
  r = await fetch(`${cb3.redirectUri}?code=the-code&state=${encodeURIComponent(cb3.state)}`)
  assert.equal(r.status, 200)
  const text = await r.text()
  assert.match(text, /登录成功/)
  const got = await cb3.done
  assert.equal(got.code, 'the-code')
  await cb3.close()
})

test('LobsterAI：登录回调超时', async () => {
  const cb = await startLoginCallback({ timeoutMs: 50 })
  await assert.rejects(cb.done, (e) => e.code === 'LOBSTERAI_LOGIN_TIMEOUT')
})

test('LobsterAI：取消登录立刻结束等待', async () => {
  const cb = await startLoginCallback({ timeoutMs: 60_000 })
  await cb.cancel()
  await assert.rejects(cb.done, (e) => e.code === 'LOBSTERAI_LOGIN_CANCELLED')
})

test('LobsterAI：exchange / refresh 解析响应', async () => {
  const fetchImpl = fakeFetch([
    [/\/api\/auth\/exchange$/, () => jsonResponse({ code: 0, message: 'ok', data: { yid: 'yid-1', accessToken: ACCESS, refreshToken: REFRESH, userId: 210138, user: { id: 210138, nickname: '185****7615', yid: 'yid-1' } } })],
    [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 0, message: 'ok', data: { yid: 'yid-1', accessToken: ACCESS2, refreshToken: REFRESH2, userId: 210138 } })],
  ])
  const ex = await exchangeAuthCode('code-1', { fetchImpl })
  assert.equal(ex.accessToken, ACCESS)
  assert.equal(ex.refreshToken, REFRESH)
  assert.equal(ex.userId, '210138')
  assert.equal(ex.nickname, '185****7615')
  assert.equal(fetchImpl.calls[0].body.authCode, 'code-1')

  const rf = await refreshAccessToken(REFRESH, { fetchImpl })
  assert.equal(rf.accessToken, ACCESS2)
  assert.equal(rf.refreshToken, REFRESH2)
  assert.equal(fetchImpl.calls[1].body.refreshToken, REFRESH)
})

test('LobsterAI：exchange 失败报 LOBSTERAI_LOGIN_EXCHANGE，refresh 被拒报 LOBSTERAI_REFRESH_REJECTED', async () => {
  const fetchImpl = fakeFetch([
    [/\/api\/auth\/exchange$/, () => jsonResponse({ code: 40102, message: '无效或已过期的授权码', data: null })],
    [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 40100, message: '登录已过期，请重新登录' }, 401)],
  ])
  await assert.rejects(exchangeAuthCode('bad', { fetchImpl }), (e) => e.code === 'LOBSTERAI_LOGIN_EXCHANGE' && /无效或已过期/.test(e.message))
  await assert.rejects(refreshAccessToken('bad', { fetchImpl }), (e) => e.code === 'LOBSTERAI_REFRESH_REJECTED')
})

test('LobsterAI：幂等键长度与字符集符合要求', () => {
  const key = newIdempotencyKey()
  assert.ok(key.length >= 1 && key.length <= 64)
  assert.match(key, /^[A-Za-z0-9._:-]+$/)
})

// ── 签到 ──

test('LobsterAI：签到成功 → claimed +100 积分', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138', name: '主号' }, env)
    const fetchImpl = fakeFetch([
      [/\/api\/client-activities\/slot\?/, () => jsonResponse(slotOk())],
      [/\/context\?configRevision=1$/, () => jsonResponse(ctxOk())],
      [/\/actions\/check_in$/, () => jsonResponse(claimOk())],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({ trigger: 'manual' })
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.ok, true)
    assert.equal(r.points, 100)
    assert.match(r.message, /\+100 积分/)
    // 请求带 Bearer 令牌，body 带 configRevision / idempotencyKey / payload
    const slotCall = fetchImpl.calls.find(c => /\/slot\?/.test(c.url))
    assert.match(slotCall.url, /placement=desktop_sidebar/)
    assert.match(slotCall.url, /clientVersion=2026\.12\.17/)
    assert.match(slotCall.url, /containerApiVersion=2/)
    assert.match(slotCall.url, /platform=/)
    const ctxCall = fetchImpl.calls.find(c => /\/context\?/.test(c.url))
    assert.equal(ctxCall.headers.Authorization, `Bearer ${ACCESS}`)
    const claimCall = fetchImpl.calls.find(c => /\/actions\/check_in$/.test(c.url))
    assert.equal(claimCall.method, 'POST')
    assert.equal(claimCall.body.configRevision, 1)
    assert.deepEqual(claimCall.body.payload, {})
    assert.ok(claimCall.body.idempotencyKey)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：context 显示今天已签 → already_claimed，不发领取请求', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138' }, env)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/context\?/, () => jsonResponse(ctxOk({ claimedToday: true, claimedDays: 5 }))],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'already_claimed')
    assert.equal(r.ok, true)
    assert.match(r.message, /今天已签/)
    assert.equal(fetchImpl.calls.some(c => /check_in/.test(c.url)), false)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：领取接口回 51104 也算今天已签', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138' }, env)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/context\?/, () => jsonResponse(ctxOk())],
      [/\/actions\/check_in$/, () => jsonResponse({ code: LOBSTERAI_CODES.ALREADY_CLAIMED, message: '活动奖励已领取', data: null })],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'already_claimed')
    assert.equal(r.ok, true)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：活动位没有活动 → no_task', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138' }, env)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse({ code: 0, message: 'ok', data: { slotState: 'empty', activity: null } })],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'no_task')
    assert.equal(r.ok, true)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：令牌过期（401）→ 用 refreshToken 续期后重试，并把新令牌写回凭据', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: fakeJwt({ sub: 210138, iat: DAY - 40 * 86400 }), refreshToken: REFRESH, userId: '210138' }, env)
    let ctxCalls = 0
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 0, message: 'ok', data: { accessToken: ACCESS2, refreshToken: REFRESH2, userId: 210138, yid: 'yid-1' } })],
      [/\/context\?/, () => {
        ctxCalls += 1
        if (ctxCalls === 1) return jsonResponse({ code: 40100, message: '登录已过期，请重新登录' }, 401)
        return jsonResponse(ctxOk())
      }],
      [/\/actions\/check_in$/, () => jsonResponse(claimOk())],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'claimed')
    assert.equal(ctxCalls, 2)
    const accounts = await listAccounts('lobsterai', env)
    assert.equal(accounts[0].accessToken, ACCESS2)
    assert.equal(accounts[0].refreshToken, REFRESH2)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：续期被拒 → needs_login（不按普通失败重试）', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: fakeJwt({ sub: 210138, iat: DAY - 40 * 86400 }), refreshToken: 'bad-refresh', userId: '210138' }, env)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 40100, message: '登录已过期，请重新登录' }, 401)],
      [/\/context\?/, () => jsonResponse({ code: 40100, message: '登录已过期，请重新登录' }, 401)],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'needs_login')
    assert.equal(r.ok, false)
    assert.equal(r.perAccount[0].outcome, 'needs_login')
  } finally {
    await cleanup()
  }
})

test('LobsterAI：没登录时 run 抛 LOBSTERAI_NOT_CONFIGURED', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl: fakeFetch([]) })
    await assert.rejects(provider.run({}), (e) => e.code === 'LOBSTERAI_NOT_CONFIGURED')
    assert.equal(await provider.needsLogin(), true)
    const acc = await provider.account()
    assert.equal(acc.loggedIn, false)
    assert.equal(acc.code, 'LOBSTERAI_NOT_CONFIGURED')
    // 干跑也不报错（但没账号时仍应提示先登录）
    await assert.rejects(provider.run({ dryRun: true }), (e) => e.code === 'LOBSTERAI_NOT_CONFIGURED')
  } finally {
    await cleanup()
  }
})

test('LobsterAI：干跑不请求签到接口', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138' }, env)
    const fetchImpl = fakeFetch([])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({ dryRun: true })
    assert.equal(r.outcome, 'dry-run')
    assert.equal(fetchImpl.calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：签到表 panel 区分可领 / 已签 / 过期', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '210138' }, env)
    const mk = (ctxBody) => createLobsteraiProvider({
      log: () => {},
      env,
      fetchImpl: fakeFetch([
        [/\/slot\?/, () => jsonResponse(slotOk())],
        [/\/context\?/, () => jsonResponse(ctxBody)],
        [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 40100, message: '登录已过期，请重新登录' }, 401)],
      ]),
    })

    const claimable = await mk(ctxOk()).panel()
    assert.equal(claimable.claimable, true)
    assert.equal(claimable.today.status, 2)
    assert.match(claimable.description, /100/)

    const claimed = await mk(ctxOk({ claimedToday: true, claimedDays: 4 })).panel()
    assert.equal(claimed.claimable, false)
    assert.equal(claimed.today.status, 3)
    assert.equal(claimed.accountCredits, 300)

    const expired = await mk({ code: 40100, message: '登录已过期' }).panel()
    assert.equal(expired.today.status, 4)
    assert.match(expired.description, /登录已过期/)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：多账号各签各的，一个过期不影响另一个', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const ACCESS_B = fakeJwt({ sub: 222, type: 'access', iat: DAY, exp: DAY + 86400 })
    await addAccount('lobsterai', { accessToken: ACCESS, refreshToken: REFRESH, userId: '111', name: 'A' }, env)
    await addAccount('lobsterai', { accessToken: ACCESS_B, refreshToken: 'bad', userId: '222', name: 'B' }, env)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/api\/auth\/refresh$/, () => jsonResponse({ code: 40100, message: '登录已过期' }, 401)],
      [/\/context\?/, ({ headers }) => (
        headers.Authorization === `Bearer ${ACCESS_B}`
          ? jsonResponse({ code: 40100, message: '登录已过期' }, 401)
          : jsonResponse(ctxOk({ claimedToday: true }))
      )],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.accounts, 2)
    const outcomes = r.perAccount.map(p => p.outcome).sort()
    assert.deepEqual(outcomes, ['already_claimed', 'needs_login'])
    // 有账号签上了（已签也算处理了），整体 ok
    assert.equal(r.ok, true)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：dryRun 写进 perAccount 结果不计数', async () => {
  const { env, cleanup } = await tempHome()
  try {
    await addAccount('lobsterai', { accessToken: ACCESS, userId: '210138' }, env)
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl: fakeFetch([]) })
    const r = await provider.run({ dryRun: true })
    assert.equal(r.points, 0)
    assert.equal(r.outcome, 'dry-run')
  } finally {
    await cleanup()
  }
})

test('LobsterAI：浏览器登录全流程（开链接 → 本地回调 → 换令牌 → 存账号）', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const opened = []
    const fetchImpl = fakeFetch([
      [/\/api\/auth\/exchange$/, ({ body }) => (
        body.authCode === 'the-code'
          ? jsonResponse({ code: 0, message: 'ok', data: { yid: 'yid-9', accessToken: ACCESS, refreshToken: REFRESH, userId: 210138, user: { id: 210138, nickname: '185****7615', yid: 'yid-9' } } })
          : jsonResponse({ code: 40102, message: '无效或已过期的授权码' })
      )],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl, opener: (url) => { opened.push(url); return true } })
    const info = await provider.loginStart()
    assert.equal(info.product, 'LobsterAI')
    assert.equal(info.userCode, '')
    assert.equal(opened.length, 1)
    assert.equal(opened[0], info.verificationUri)
    assert.match(opened[0], /^https:\/\/lobsterai\.youdao\.com\/portal#\/login\?/)

    // 从打开的门户地址里取出 redirect_uri / state，模拟门户把 code 回调回本地
    const hashQ = new URLSearchParams(opened[0].split('#')[1].split('?')[1])
    const redirect = new URL(hashQ.get('redirect_uri'))
    redirect.searchParams.set('code', 'the-code')
    redirect.searchParams.set('state', hashQ.get('state'))
    const wait = provider.loginWait({ timeoutMs: 5000 })
    const cbRes = await fetch(redirect.toString())
    assert.equal(cbRes.status, 200)
    const res = await wait
    assert.equal(res.ok, true)
    assert.equal(res.account, '185****7615')
    const accounts = await listAccounts('lobsterai', env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].accessToken, ACCESS)
    assert.equal(accounts[0].refreshToken, REFRESH)
    assert.equal(accounts[0].userId, '210138')

    // 同一个账号再登录一次：更新那条，不新增
    const info2 = await provider.loginStart()
    const hq2 = new URLSearchParams(info2.verificationUri.split('#')[1].split('?')[1])
    const redirect2 = new URL(hq2.get('redirect_uri'))
    redirect2.searchParams.set('code', 'the-code')
    redirect2.searchParams.set('state', hq2.get('state'))
    const wait2 = provider.loginWait({ timeoutMs: 5000 })
    await fetch(redirect2.toString())
    await wait2
    assert.equal((await listAccounts('lobsterai', env)).length, 1)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：取消浏览器登录会让 loginWait 立刻失败', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl: fakeFetch([]), opener: () => true })
    await provider.loginStart()
    const wait = provider.loginWait({ timeoutMs: 5000 })
    provider.cancelLogin()
    await assert.rejects(wait, (e) => e.code === 'LOBSTERAI_LOGIN_CANCELLED')
  } finally {
    await cleanup()
  }
})

test('LobsterAI：解析粘贴回来的回调地址（整条地址 / 查询串 / 裸授权码 / 无效内容）', () => {
  const url = 'http://127.0.0.1:54321/auth/callback?return_to=https%3A%2F%2Flobsterai.youdao.com%2Fportal%23%2Flogin&code=the-code&state=st-1'
  assert.deepEqual(parseCallbackInput(url), { code: 'the-code', state: 'st-1' })
  assert.deepEqual(parseCallbackInput('?code=c2&state=s2'), { code: 'c2', state: 's2' })
  assert.deepEqual(parseCallbackInput('code=c3&state=s3'), { code: 'c3', state: 's3' })
  assert.deepEqual(parseCallbackInput('  c4  '), { code: 'c4', state: '' })
  // 贴成了门户登录页（没有 code）：标成 invalid
  assert.equal(parseCallbackInput('https://lobsterai.youdao.com/portal#/login?source=electron').invalid, true)
  assert.equal(parseCallbackInput('https://lobsterai.youdao.com/portal#/login?source=electron').code, '')
  assert.deepEqual(parseCallbackInput(''), { code: '', state: '' })
})

test('LobsterAI：远程 / VPS 登录——把回调地址粘贴回来也能完成登录', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const fetchImpl = fakeFetch([
      [/\/api\/auth\/exchange$/, ({ body }) => (
        body.authCode === 'pasted-code'
          ? jsonResponse({ code: 0, message: 'ok', data: { yid: 'yid-7', accessToken: ACCESS, refreshToken: REFRESH, userId: 210138, user: { id: 210138, nickname: 'vps-user', yid: 'yid-7' } } })
          : jsonResponse({ code: 40102, message: '无效或已过期的授权码' })
      )],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl, opener: () => false })
    const info = await provider.loginStart()
    // loginStart 要告诉面板/CLI：回调是本地地址，可以粘贴回来
    assert.equal(info.remote, true)
    assert.match(info.callbackUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    const hashQ = new URLSearchParams(info.verificationUri.split('#')[1].split('?')[1])
    const redirect = new URL(hashQ.get('redirect_uri'))
    const state = hashQ.get('state')

    const wait = provider.loginWait({ timeoutMs: 5000 })
    // state 不对：拒绝，但登录还在等
    await assert.rejects(
      provider.loginSubmit(`${redirect.origin}${redirect.pathname}?code=pasted-code&state=wrong`),
      (e) => e.code === 'LOBSTERAI_LOGIN_STATE',
    )
    // 没有 code（贴成了登录页地址）：拒绝
    await assert.rejects(
      provider.loginSubmit('https://lobsterai.youdao.com/portal#/login?source=electron'),
      (e) => e.code === 'LOBSTERAI_LOGIN_STATE',
    )
    // 正确回调地址（带正确 state）
    const submitted = await provider.loginSubmit(`${redirect.origin}${redirect.pathname}?code=pasted-code&state=${encodeURIComponent(state)}`)
    assert.equal(submitted.ok, true)
    const res = await wait
    assert.equal(res.ok, true)
    assert.equal(res.account, 'vps-user')
    const accounts = await listAccounts('lobsterai', env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].accessToken, ACCESS)
  } finally {
    await cleanup()
  }
})

test('LobsterAI：没有进行中的登录时粘贴回调地址会报错', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const provider = createLobsteraiProvider({ log: () => {}, env, fetchImpl: fakeFetch([]) })
    await assert.rejects(provider.loginSubmit('http://127.0.0.1:1/auth/callback?code=x&state=y'), (e) => e.code === 'LOBSTERAI_NO_PENDING_LOGIN')
  } finally {
    await cleanup()
  }
})

test('LobsterAI：面板服务端 /login/submit 转发粘贴的回调地址', async () => {
  const calls = []
  const runner = {
    async loginSubmit(id, input) { calls.push({ id, input }); return { ok: true, message: '已收到授权码，正在完成登录…' } },
    meta: () => [], metaAsync: async () => [],
  }
  const handler = createHandler({ prefix: '', pkgRoot: process.cwd(), runner, scheduler: null, version: 'test', log: () => {}, env: process.env })
  const srv = createServer(handler)
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  try {
    // 没有自定义头：当成跨站请求拒绝
    let res = await fetch(`http://127.0.0.1:${port}/login/submit?id=lobsterai`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: 'x' }),
    })
    assert.equal(res.status, 403)
    res = await fetch(`http://127.0.0.1:${port}/login/submit?id=lobsterai`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-checkin-all': '1' },
      body: JSON.stringify({ input: 'http://127.0.0.1:1234/auth/callback?code=c&state=s' }),
    })
    const json = await res.json()
    assert.equal(json.ok, true)
    assert.deepEqual(calls[0], { id: 'lobsterai', input: 'http://127.0.0.1:1234/auth/callback?code=c&state=s' })
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }
})

test('LobsterAI：本机打开浏览器时面板不显示「粘贴回调地址」，VPS / 远程才显示', async () => {
  const makeRunner = (opened) => ({
    async loginStart() {
      return {
        userCode: '', verificationUri: 'https://lobsterai.youdao.com/portal#/login?x=1',
        verificationUriComplete: 'https://lobsterai.youdao.com/portal#/login?x=1',
        expiresInSec: 300, opened, product: 'LobsterAI', remote: true,
        callbackUri: 'http://127.0.0.1:4567/auth/callback',
      }
    },
    meta: () => [], metaAsync: async () => [],
  })
  const start = async (opened) => {
    const handler = createHandler({ prefix: '', pkgRoot: process.cwd(), runner: makeRunner(opened), scheduler: null, version: 'test', log: () => {}, env: process.env })
    const srv = createServer(handler)
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/login/start?id=lobsterai`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-checkin-all': '1' }, body: '{}',
      })
      return await res.json()
    } finally {
      await new Promise((resolve) => srv.close(resolve))
    }
  }
  // 本机（请求来自 127.0.0.1）且浏览器打开了：回调能自动回来，不用粘贴
  assert.equal((await start(true)).remote, false)
  // 没打开浏览器（VPS / 无图形界面）：显示粘贴框
  assert.equal((await start(false)).remote, true)
})

// ── 本机桌面端 / 版本号 ──

test('LobsterAI：JWT 载荷解析（不验签）', () => {
  const p = jwtPayload(ACCESS)
  assert.equal(p.sub, 210138)
  assert.equal(jwtPayload('not-a-jwt'), null)
  assert.equal(jwtPayload(''), null)
})

test('LobsterAI：客户端版本从环境变量或默认值取', async () => {
  assert.equal(await detectClientVersion({ LOBSTERAI_VERSION: '2027.1.1' }), '2027.1.1')
  const v = await detectClientVersion({ HOME: '/nonexistent-home' })
  assert.match(v, /^\d{4}\.\d+\.\d+$/)
})

test('LobsterAI：只读本机桌面端 SQLite（auth_tokens / auth_user）', async () => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { return }
  const dir = await mkdtemp(join(tmpdir(), 'lobsterai-sqlite-'))
  try {
    const dataDir = join(dir, 'LobsterAI')
    await mkdir(dataDir, { recursive: true })
    const dbPath = lobsteraiDbPath({ LOBSTERAI_DATA_DIR: dataDir })
    assert.equal(dbPath, join(dataDir, 'lobsterai.sqlite'))
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER)')
    const ins = db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)')
    ins.run('auth_tokens', JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH }), 1)
    ins.run('auth_user', JSON.stringify({ id: 210138, nickname: '185****7615', yid: 'yid-1', avatarUrl: '', status: 1 }), 1)
    db.close()

    const env = { ...process.env, LOBSTERAI_DATA_DIR: dataDir }
    const local = await readLocalLogin(env)
    assert.equal(local.local, true)
    assert.equal(local.key, 'local')
    assert.equal(local.accessToken, ACCESS)
    assert.equal(local.refreshToken, REFRESH)
    assert.equal(local.userId, '210138')
    assert.equal(local.nickname, '185****7615')
    assert.equal(local.yid, 'yid-1')

    // 本机账号直接能读到（没配 manual 也算已登录）
    const accounts = await loadAccounts({ ...env, DSH_CHECKIN_ALL_HOME: join(dir, 'home') })
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].local, true)
    assert.match(accounts[0].label, /本机 LobsterAI/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LobsterAI：手动账号与本机同 userId 时不重复；localRefreshed 比库里新就用它', async () => {
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { return }
  const dir = await mkdtemp(join(tmpdir(), 'lobsterai-sqlite2-'))
  try {
    const dataDir = join(dir, 'LobsterAI')
    await mkdir(dataDir, { recursive: true })
    const db = new DatabaseSync(lobsteraiDbPath({ LOBSTERAI_DATA_DIR: dataDir }))
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER)')
    const ins = db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)')
    ins.run('auth_tokens', JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH }), 1)
    ins.run('auth_user', JSON.stringify({ id: 210138, nickname: '本机号' }), 1)
    db.close()

    const home = join(dir, 'home')
    const env = { ...process.env, DSH_CHECKIN_ALL_HOME: home, LOBSTERAI_DATA_DIR: dataDir }
    const { editManual } = await import('../lib/checkin-secrets.js')
    // 本机续期后的令牌（iat 更新）
    await editManual('lobsterai', (m) => {
      m.localRefreshed = { userId: '210138', accessToken: ACCESS2, refreshToken: REFRESH2, updatedAt: new Date().toISOString() }
    }, env)
    let accounts = await loadAccounts(env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].accessToken, ACCESS2)
    assert.equal(accounts[0].refreshToken, REFRESH2)

    // 手动加了同 userId 的账号：以手动那条为准，不重复签
    await addAccount('lobsterai', { accessToken: ACCESS2, refreshToken: REFRESH2, userId: '210138', name: '手动号' }, env)
    accounts = await loadAccounts(env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].id, '1')
    assert.equal(accounts[0].label, '手动号')
    // 加账号不会把 localRefreshed 弄丢
    const secrets = await loadSecrets(env)
    assert.equal(secrets.checkin.manual.lobsterai.localRefreshed.accessToken, ACCESS2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LobsterAI：只读模式下不写续期后的令牌', async () => {
  const { env, cleanup } = await tempHome()
  try {
    const roEnv = { ...env, DSH_CHECKIN_ALL_READONLY: '1' }
    await addAccount('lobsterai', { accessToken: fakeJwt({ sub: 210138, iat: DAY - 40 * 86400 }), refreshToken: REFRESH, userId: '210138' }, roEnv)
    const fetchImpl = fakeFetch([
      [/\/slot\?/, () => jsonResponse(slotOk())],
      [/\/context\?/, () => jsonResponse({ code: 40100, message: '登录已过期' }, 401)],
    ])
    const provider = createLobsteraiProvider({ log: () => {}, env: roEnv, fetchImpl })
    const r = await provider.run({})
    assert.equal(r.outcome, 'needs_login')
    assert.equal(fetchImpl.calls.some(c => /\/api\/auth\/refresh$/.test(c.url)), false, '只读模式不该调续期')
  } finally {
    await cleanup()
  }
})
