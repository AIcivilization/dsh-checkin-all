import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EPIC_CLIENTS, createDeviceAuth, fetchOwnedItems, launcherToken, pollDeviceLogin, startDeviceLogin,
} from '../lib/providers/epic-login.js'
import { createEpicProvider, ownsGame } from '../lib/providers/epic.js'
import { addAccount, listAccounts } from '../lib/checkin-secrets.js'
import { OUTCOME } from '../lib/providers/base.js'

const NOW = Date.parse('2026-12-09T18:00:00Z')
const clientOf = (auth) => {
  const [id] = Buffer.from(String(auth || '').replace(/^basic /i, ''), 'base64').toString().split(':')
  return Object.entries(EPIC_CLIENTS).find(([, c]) => c.id === id)?.[0] || '?'
}
const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body })

/**
 * 假的 Epic：设备码登录要轮询 pendingPolls 次才确认；
 * deviceAuth 的 secret 对得上才给 token；游戏库是 owned 数组。
 */
function fakeEpic({ pendingPolls = 2, owned = [], deadSecret = false, promo = null } = {}) {
  const calls = []
  let polls = 0
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : {}
    const auth = (init.headers && init.headers.Authorization) || ''
    calls.push({ path: u.pathname, grant: form.grant_type, client: auth.startsWith('basic') ? clientOf(auth) : '' })
    if (u.pathname.endsWith('/freeGamesPromotions')) return reply(200, promo)
    if (u.pathname.endsWith('/oauth/token')) {
      const client = clientOf(auth)
      if (form.grant_type === 'client_credentials' && client === 'switch') return reply(200, { access_token: 'anon' })
      if (form.grant_type === 'device_code') {
        polls += 1
        if (polls <= pendingPolls) return reply(400, { errorCode: 'errors.com.epicgames.account.oauth.authorization_pending' })
        return reply(200, { access_token: 'switch-user', account_id: 'acc1', displayName: '玩家一号' })
      }
      if (form.grant_type === 'exchange_code' && form.exchange_code === 'ex-switch-user' && client === 'ios') return reply(200, { access_token: 'ios-user', account_id: 'acc1' })
      if (form.grant_type === 'device_auth' && client === 'ios') {
        if (deadSecret || form.secret !== 'sec1') return reply(400, { errorCode: 'errors.com.epicgames.account.invalid_account_credentials', errorMessage: 'Sorry the account credentials you are using are invalid' })
        return reply(200, { access_token: 'ios-device', account_id: form.account_id, displayName: '玩家一号' })
      }
      if (form.grant_type === 'exchange_code' && form.exchange_code === 'ex-ios-device' && client === 'launcher') return reply(200, { access_token: 'launcher', account_id: 'acc1', displayName: '玩家一号' })
      return reply(400, { errorCode: 'errors.com.epicgames.common.oauth.invalid_request', errorMessage: `unexpected ${form.grant_type}/${client}` })
    }
    if (u.pathname.endsWith('/oauth/deviceAuthorization')) {
      return reply(200, { user_code: 'ABCD1234', device_code: 'dc', verification_uri_complete: 'https://www.epicgames.com/activate?userCode=ABCD1234', interval: 0, expires_in: 600 })
    }
    if (u.pathname.endsWith('/oauth/exchange')) return reply(200, { code: `ex-${auth.replace(/^bearer /, '')}` })
    if (u.pathname.endsWith('/public/account/acc1/deviceAuth')) {
      assert.equal(auth, 'bearer ios-user', 'deviceAuth 要用 iOS 客户端的 token 建')
      return reply(200, { deviceId: 'dev1', accountId: 'acc1', secret: 'sec1' })
    }
    if (u.pathname.endsWith('/account/acc1/entitlements')) {
      assert.equal(auth, 'bearer launcher')
      const start = Number(u.searchParams.get('start'))
      const count = Number(u.searchParams.get('count'))
      return reply(200, owned.slice(start, start + count))
    }
    return reply(404, { errorCode: 'errors.com.epicgames.common.not_found' })
  }
  return { fetchImpl, calls }
}

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'epic-login-'))
  try { return await fn({ ...process.env, DSH_CHECKIN_ALL_HOME: home }) } finally { await rm(home, { recursive: true, force: true }) }
}

const noWait = async () => {}

test('设备码登录：等确认 → 换 iOS 客户端 → 建长期登录（deviceAuth）', async () => {
  const { fetchImpl, calls } = fakeEpic({ pendingPolls: 2 })
  const device = await startDeviceLogin({ fetchImpl })
  assert.equal(device.userCode, 'ABCD1234')
  assert.match(device.verificationUriComplete, /activate\?userCode=ABCD1234/)
  const tok = await pollDeviceLogin(device, { fetchImpl, wait: noWait })
  assert.equal(tok.access_token, 'switch-user')
  assert.equal(calls.filter(c => c.grant === 'device_code').length, 3, '前两次是 authorization_pending')
  const auth = await createDeviceAuth(tok, { fetchImpl })
  assert.deepEqual(auth, { accountId: 'acc1', deviceId: 'dev1', secret: 'sec1', displayName: '玩家一号' })
})

test('设备码过期就停，不会无限轮询', async () => {
  const { fetchImpl } = fakeEpic({ pendingPolls: 1e9 })
  const device = await startDeviceLogin({ fetchImpl })
  let t = 0
  await assert.rejects(
    pollDeviceLogin({ ...device, expiresInSec: 30 }, { fetchImpl, wait: async () => { t += 10_000 }, now: () => t }),
    { code: 'EPIC_LOGIN_TIMEOUT' },
  )
})

test('长期登录 → 启动器 token → 游戏库（分页读完）', async () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ catalogItemId: `x${i}` }))
  const { fetchImpl } = fakeEpic({ owned: [...many, { catalogItemId: 'game-a' }, { catalogItemId: 'gone', active: false }] })
  const tok = await launcherToken({ accountId: 'acc1', deviceId: 'dev1', secret: 'sec1' }, { fetchImpl })
  assert.equal(tok.accessToken, 'launcher')
  const owned = await fetchOwnedItems(tok, { fetchImpl })
  assert.equal(owned.size, 1001)
  assert.ok(owned.has('game-a'))
  assert.ok(!owned.has('gone'), '失效的权益不算')
})

test('改了密码 / 撤销了：报 EPIC_AUTH_INVALID', async () => {
  const { fetchImpl } = fakeEpic({ deadSecret: true })
  await assert.rejects(launcherToken({ accountId: 'acc1', deviceId: 'dev1', secret: 'sec1' }, { fetchImpl }), { code: 'EPIC_AUTH_INVALID' })
})

test('捆绑包要所有 item 都在库里才算', () => {
  assert.ok(ownsGame(new Set(['a', 'b']), { items: ['a', 'b'] }))
  assert.ok(!ownsGame(new Set(['a']), { items: ['a', 'b'] }))
  assert.ok(!ownsGame(new Set(['a']), { items: [] }))
})

const PROMO = {
  data: { Catalog: { searchStore: { elements: [{
    id: 'offer1', namespace: 'ns1', title: 'Free Game', items: [{ id: 'item1', namespace: 'ns1' }],
    promotions: { promotionalOffers: [{ promotionalOffers: [{ startDate: '2026-12-03T16:00:00.000Z', endDate: '2026-12-10T16:00:00.000Z', discountSetting: { discountPercentage: 0 } }] }] },
  }] } } },
}

test('面板里点「登录」：后台轮询，存下长期登录，之后自动查库', () => withHome(async (env) => {
  const { fetchImpl } = fakeEpic({ pendingPolls: 1, owned: [{ catalogItemId: 'item1' }], promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  assert.equal((await p.account()).linked, false)
  assert.equal((await p.run({ trigger: 'auto' })).outcome, OUTCOME.TO_CLAIM, '没登录、没手动标记 → 待领取')

  const info = await p.loginStart()
  assert.equal(info.userCode, 'ABCD1234')
  let r
  for (let i = 0; i < 20; i += 1) {
    r = await p.loginWait({ timeoutMs: 200 })
    if (r.ok) break
    assert.equal(r.pending, true)
  }
  assert.equal(r.ok, true)
  assert.equal(r.account, '玩家一号')
  const saved = await listAccounts('epic', env)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].deviceId, 'dev1')

  // 同一个账号再登一次是更新，不重复加
  await p.loginStart()
  for (let i = 0; i < 20; i += 1) { if ((await p.loginWait({ timeoutMs: 200 })).ok) break }
  assert.equal((await listAccounts('epic', env)).length, 1)

  const acc = await p.account()
  assert.equal(acc.linked, true)
  const panel = await p.panel()
  assert.equal(panel.epic.current[0].inLibrary, true)
  assert.equal(panel.epic.current[0].claimed, true)
  assert.equal((await p.run({ trigger: 'manual' })).outcome, OUTCOME.ALREADY, '库里有了 → 本周已领')
}))

test('库里没有 → 待领取，并说清是哪个账号没领', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'acc1', deviceId: 'dev1', secret: 'sec1', name: '主号' }, env)
  const { fetchImpl } = fakeEpic({ owned: [{ catalogItemId: 'other' }], promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  const panel = await p.panel()
  assert.equal(panel.epic.current[0].claimed, false)
  assert.deepEqual(panel.epic.current[0].missingFor, ['主号'], '用本机的备注名，不被 Epic 昵称覆盖')
  assert.equal((await p.run({ trigger: 'manual' })).outcome, OUTCOME.TO_CLAIM)
}))

test('登录失效：提示重新登录，手动标记照样能用', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'acc1', deviceId: 'dev1', secret: 'old', name: '主号' }, env)
  const { fetchImpl } = fakeEpic({ promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  const r1 = await p.run({ trigger: 'manual' })
  assert.equal(r1.outcome, OUTCOME.TO_CLAIM)
  assert.match(r1.message, /主号 的登录失效了/)
  await p.mark('offer1', true)
  const panel = await p.panel()
  assert.equal(panel.epic.current[0].claimed, true)
  assert.equal(panel.epic.current[0].inLibrary, false)
  assert.equal((await p.run({ trigger: 'manual' })).outcome, OUTCOME.ALREADY)
}))

test('取消登录后不会再存账号', () => withHome(async (env) => {
  const { fetchImpl } = fakeEpic({ pendingPolls: 3, promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  await p.loginStart()
  p.cancelLogin()
  await assert.rejects(p.loginWait(), { code: 'EPIC_NO_PENDING_LOGIN' })
  await new Promise(r => setTimeout(r, 50))
  assert.equal((await listAccounts('epic', env)).length, 0)
}))
