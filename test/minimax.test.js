// MiniMax 签到：网关按 User-Agent 判「真客户端」——非浏览器 UA 的 claim 只回合成成功响应，
// 积分不进账本。这里钉住：1) 请求带浏览器 UA；2) 以服务端账本复核是否真的入账。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claim, fetchCredits, DESKTOP_USER_AGENT } from '../lib/signin.js'
import { countCreditedToday, createMinimaxProvider } from '../lib/providers/minimax.js'
import { beijingDayKey } from '../lib/tz.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function panelData(statusToday = 2) {
  return {
    scene: 2,
    days: [
      { day_no: 1, points: 400, status: 3, is_today: false, bonus_points: 0 },
      { day_no: 2, points: 1000, status: statusToday, is_today: true, bonus_points: 0 },
      { day_no: 3, points: 400, status: 1, is_today: false, bonus_points: 0 },
    ],
  }
}

/** 起一个假网关：按路径返回签到表 / 账本 / claim 结果 */
function mockGateway({
  todayStatus = 2,
  ledger = [],
  claimResult = 1,
  claimGrants = false,
  ledgerDown = false,
  claimId = '2133798470153196402',
} = {}) {
  const state = { ledger: [...ledger], claims: 0, claimUAs: [], creditUrls: [] }
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const headers = init.headers || {}
    if (u.includes('/signin/status')) {
      return jsonResponse({ base_resp: { status_code: 0 }, data: panelData(todayStatus) })
    }
    if (u.includes('/credit/details')) {
      state.creditUrls.push(u)
      if (ledgerDown) return jsonResponse({ error: 'boom' }, 500)
      return jsonResponse({
        base_resp: { status_code: 0 },
        total_count: state.ledger.length,
        details: state.ledger,
      })
    }
    if (u.includes('/signin/claim')) {
      state.claims += 1
      state.claimUAs.push(headers['user-agent'] || headers['User-Agent'] || '')
      if (claimGrants) {
        state.ledger.push({
          credit_type: 2,
          granted_amount: '1000.00',
          remaining_amount: '1000.00',
          consumed_amount: '0.00',
          granted_at_ms: Date.now(),
          expire_at_ms: 1800115200000,
        })
      }
      return jsonResponse({
        base_resp: { status_code: 0 },
        data: {
          claim_result: claimResult,
          claim_id: claimId,
          day_no: 2,
          points: 1000,
          expire_at_ms: 1800115200000,
          panel: panelData(3),
        },
      })
    }
    return jsonResponse({ error: 'unexpected' }, 404)
  }
  return { state, restore: () => { globalThis.fetch = origFetch } }
}

function makeProvider() {
  const provider = createMinimaxProvider({ creditPoll: { attempts: 2, intervalMs: 0 } })
  provider.token = async () => ({ ns: { buildEnv: 'prod', region: 'cn' }, token: 't' })
  return provider
}

test('claim 请求带浏览器 UA（官方桌面端 UA），不再用 MiniMaxCode', async () => {
  const realFetch = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init = {}) => {
    seen = { url: String(url), headers: init.headers || {} }
    return jsonResponse({ base_resp: { status_code: 0 }, data: { claim_result: 2, claim_id: '1', day_no: 2, points: 1000 } })
  }
  try {
    await claim({ buildEnv: 'prod', region: 'cn', token: 't', timeZone: 'Asia/Shanghai' })
  } finally {
    globalThis.fetch = realFetch
  }
  const ua = seen.headers['user-agent'] || seen.headers['User-Agent'] || ''
  assert.equal(ua, DESKTOP_USER_AGENT)
  assert.match(ua, /Mozilla\/5\.0/, 'UA 得是浏览器 UA，否则网关只回合成响应')
  assert.doesNotMatch(ua, /^MiniMaxCode$/)
  assert.match(seen.url, /signin\/claim/)
})

test('账本只把 credit_type=2 且落在北京今天的算今天签到过', () => {
  const now = Date.now()
  const today = beijingDayKey(new Date(now))
  const yesterday = beijingDayKey(new Date(now - 3 * 24 * 3600 * 1000))
  const count = countCreditedToday([
    { creditType: 2, granted: 1000, grantedAtMs: now },
    { creditType: 1, granted: 2000, grantedAtMs: now },
    { creditType: 2, granted: 400, grantedAtMs: new Date(`${yesterday}T01:00:00Z`).getTime() },
    { creditType: 2, granted: 0, grantedAtMs: now },
  ], today)
  assert.equal(count, 1)
})

test('账本翻页：显式 page_size 并把多页 entries 合并', async () => {
  const origFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    const page = new URL(String(url)).searchParams.get('page')
    const all = [
      { credit_type: 2, granted_amount: '400.00', remaining_amount: '400.00', granted_at_ms: 1, expire_at_ms: 2 },
      { credit_type: 2, granted_amount: '1000.00', remaining_amount: '1000.00', granted_at_ms: 3, expire_at_ms: 4 },
      { credit_type: 2, granted_amount: '400.00', remaining_amount: '400.00', granted_at_ms: 5, expire_at_ms: 6 },
    ]
    const size = 2
    const start = page === '2' ? size : 0
    return jsonResponse({
      base_resp: { status_code: 0 },
      total_count: all.length,
      details: all.slice(start, start + size),
    })
  }
  try {
    const c = await fetchCredits({ buildEnv: 'prod', region: 'cn', token: 't', pageSize: 2 })
    assert.equal(c.entries.length, 3)
    assert.equal(c.totalCount, 3)
    assert.equal(c.granted, 1800)
    assert.equal(urls.length, 2)
    assert.match(urls[0], /page=1&page_size=2/)
    assert.match(urls[1], /page=2&page_size=2/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('合成成功响应不入账 → 不算签到成功（failed，不记 claimed）', async () => {
  const gw = mockGateway({ claimResult: 1, claimGrants: false })
  try {
    const result = await makeProvider().run()
    assert.equal(result.ok, false)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.points, 0)
    assert.match(result.message, /账本/)
    assert.equal(gw.state.claims, 1)
    assert.match(gw.state.claimUAs[0], /Mozilla\/5\.0/)
  } finally {
    gw.restore()
  }
})

test('claim_result=2 但账本没有今天的入账 → failed，不当成已签到', async () => {
  const gw = mockGateway({ claimResult: 2, claimGrants: false })
  try {
    const result = await makeProvider().run()
    assert.equal(result.ok, false)
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, /账本/)
  } finally {
    gw.restore()
  }
})

test('真发放：claim 后账本多出入账 → claimed 并记积分', async () => {
  const gw = mockGateway({ claimResult: 1, claimGrants: true })
  try {
    const result = await makeProvider().run()
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'claimed')
    assert.equal(result.points, 1000)
    assert.equal(result.claimId, '2133798470153196402')
    assert.match(result.message, /签到成功：第 2 天，\+1000 分/)
  } finally {
    gw.restore()
  }
})

test('面板显示已领但账本没有入账 → 重试 claim，真入账才算成功（补领）', async () => {
  const gw = mockGateway({ todayStatus: 3, claimResult: 1, claimGrants: true })
  try {
    const result = await makeProvider().run()
    assert.equal(gw.state.claims, 1)
    assert.equal(result.outcome, 'claimed')
    assert.equal(result.points, 1000)
  } finally {
    gw.restore()
  }
})

test('账本已有今天的入账 → 直接 already_claimed，不再打 claim', async () => {
  const gw = mockGateway({
    todayStatus: 2,
    ledger: [{
      credit_type: 2, granted_amount: '400.00', remaining_amount: '400.00',
      granted_at_ms: Date.now(), expire_at_ms: 1800115200000,
    }],
  })
  try {
    const result = await makeProvider().run()
    assert.equal(gw.state.claims, 0)
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'already_claimed')
  } finally {
    gw.restore()
  }
})

test('账本读不到时退回信接口结果，并标明未能复核', async () => {
  const gw = mockGateway({ claimResult: 1, claimGrants: true, ledgerDown: true })
  try {
    const result = await makeProvider().run()
    assert.equal(result.ok, true)
    assert.equal(result.outcome, 'claimed')
    assert.match(result.message, /未能复核/)
  } finally {
    gw.restore()
  }
})
