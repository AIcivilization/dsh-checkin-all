// 钉住 MiniMax 签到的两个真问题：
//   1) 网关按 User-Agent 判「真客户端」——非浏览器 UA 的 claim 只回合成成功响应，不入账。
//   2) 「今天签没签上」只能看服务端账本，不能看接口怎么说。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claim } from '../lib/signin.js'
import { countCreditedToday } from '../lib/providers/minimax.js'
import { beijingDayKey } from '../lib/tz.js'

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('claim 请求必须带浏览器 UA（服务端据此决定给不给真发积分）', async () => {
  const realFetch = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init = {}) => {
    seen = { url: String(url), headers: init.headers || {} }
    return jsonResponse({
      base_resp: { status_code: 0 },
      data: { claim_result: 2, claim_id: '1', day_no: 4, points: 1000 },
    })
  }
  try {
    await claim({ buildEnv: 'prod', region: 'cn', token: 't', timeZone: 'Asia/Shanghai' })
  } finally {
    globalThis.fetch = realFetch
  }
  const ua = seen.headers['user-agent'] || seen.headers['User-Agent'] || ''
  assert.match(ua, /Mozilla\/5\.0/, 'UA 得是浏览器 UA，否则网关只回合成响应')
  assert.doesNotMatch(ua, /^MiniMaxCode$/, '老的纯脚本 UA 会被降级')
  assert.match(seen.url, /signin\/claim/)
})

test('账本里只有 credit_type=2 且落在今天的算今天签到过', () => {
  const now = Date.now()
  const day = beijingDayKey(new Date(now))
  const other = beijingDayKey(new Date(now - 3 * 24 * 3600 * 1000))
  const count = countCreditedToday([
    { creditType: 2, granted: 1000, grantedAtMs: now },
    { creditType: 1, granted: 2000, grantedAtMs: now },
    { creditType: 2, granted: 400, grantedAtMs: new Date(`${other}T01:00:00Z`).getTime() },
  ], day)
  assert.equal(count, 1)
})
