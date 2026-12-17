import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EPIC_CLIENTS, createDeviceAuth, fetchOwnedItems, launcherToken, pollDeviceLogin, startDeviceLogin,
} from '../lib/providers/epic-login.js'
import { createEpicProvider, epicLoginUrl, ownsGame } from '../lib/providers/epic.js'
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
 * disabled 里的客户端一律回 client_disabled（现实里 iOS 已经停用）；
 * deviceAuth 只认建它的那个客户端，secret 对得上才给 token；游戏库是 owned 数组。
 */
function fakeEpic({ pendingPolls = 2, owned = [], deadSecret = false, promo = null, disabled = ['ios'] } = {}) {
  const calls = []
  let polls = 0
  let deviceAuthClient = ''
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : {}
    const auth = (init.headers && init.headers.Authorization) || ''
    calls.push({ path: u.pathname, grant: form.grant_type, client: auth.startsWith('basic') ? clientOf(auth) : '' })
    if (u.pathname.endsWith('/freeGamesPromotions')) return reply(200, promo)
    if (u.pathname.endsWith('/oauth/token')) {
      const client = clientOf(auth)
      if (disabled.includes(client)) return reply(400, { errorCode: 'errors.com.epicgames.account.client_disabled', errorMessage: 'Sorry the client you are using has been disabled' })
      if (form.grant_type === 'client_credentials' && client === 'switch') return reply(200, { access_token: 'anon' })
      if (form.grant_type === 'device_code') {
        polls += 1
        if (polls <= pendingPolls) return reply(400, { errorCode: 'errors.com.epicgames.account.oauth.authorization_pending' })
        return reply(200, { access_token: 'switch-user', account_id: 'acc1', displayName: '玩家一号' })
      }
      if (form.grant_type === 'exchange_code' && form.exchange_code === 'ex-switch-user') return reply(200, { access_token: `${client}-user`, account_id: 'acc1' })
      if (form.grant_type === 'device_auth') {
        if (client !== deviceAuthClient) return reply(400, { errorCode: 'errors.com.epicgames.account.invalid_account_credentials', errorMessage: 'wrong client' })
        if (deadSecret || form.secret !== 'sec1') return reply(400, { errorCode: 'errors.com.epicgames.account.invalid_account_credentials', errorMessage: 'Sorry the account credentials you are using are invalid' })
        return reply(200, { access_token: 'device-token', account_id: form.account_id, displayName: '玩家一号' })
      }
      if (form.grant_type === 'exchange_code' && form.exchange_code === 'ex-device-token' && client === 'launcher') return reply(200, { access_token: 'launcher', account_id: 'acc1', displayName: '玩家一号' })
      return reply(400, { errorCode: 'errors.com.epicgames.common.oauth.invalid_request', errorMessage: `unexpected ${form.grant_type}/${client}` })
    }
    if (u.pathname.endsWith('/oauth/deviceAuthorization')) {
      return reply(200, { user_code: 'ABCD1234', device_code: 'dc', verification_uri_complete: 'https://www.epicgames.com/activate?userCode=ABCD1234', interval: 0, expires_in: 600 })
    }
    if (u.pathname.endsWith('/oauth/exchange')) return reply(200, { code: `ex-${auth.replace(/^bearer /, '')}` })
    if (u.pathname.endsWith('/public/account/acc1/deviceAuth')) {
      deviceAuthClient = auth.replace(/^bearer /, '').replace(/-user$/, '')
      return reply(200, { deviceId: 'dev1', accountId: 'acc1', secret: 'sec1' })
    }
    if (u.pathname.endsWith('/public/account/acc1')) {
      assert.equal(auth, 'bearer launcher')
      return reply(200, { id: 'acc1', displayName: '玩家一号', country: 'us' })
    }
        if (u.pathname.endsWith('/account/acc1/entitlements')) {
      assert.equal(auth, 'bearer launcher')
      const start = Number(u.searchParams.get('start'))
      const count = Number(u.searchParams.get('count'))
      return reply(200, owned.slice(start, start + count))
    }
    return reply(404, { errorCode: 'errors.com.epicgames.common.not_found' })
  }
  return { fetchImpl, calls, get deviceAuthClient() { return deviceAuthClient }, set deviceAuthClient(v) { deviceAuthClient = v } }
}

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'epic-login-'))
  try { return await fn({ ...process.env, DSH_CHECKIN_ALL_HOME: home }) } finally { await rm(home, { recursive: true, force: true }) }
}

const noWait = async () => {}

test('设备码登录：等确认 → 换 Android 客户端 → 建长期登录（deviceAuth）', async () => {
  const { fetchImpl, calls } = fakeEpic({ pendingPolls: 2 })
  const device = await startDeviceLogin({ fetchImpl })
  assert.equal(device.userCode, 'ABCD1234')
  assert.match(device.verificationUriComplete, /activate\?userCode=ABCD1234/)
  const tok = await pollDeviceLogin(device, { fetchImpl, wait: noWait })
  assert.equal(tok.access_token, 'switch-user')
  assert.equal(calls.filter(c => c.grant === 'device_code').length, 3, '前两次是 authorization_pending')
  const auth = await createDeviceAuth(tok, { fetchImpl })
  assert.deepEqual(auth, { accountId: 'acc1', deviceId: 'dev1', secret: 'sec1', displayName: '玩家一号', client: 'android' })
})

test('Android 也被停用了：自动换 Switch 客户端建长期登录，之后用它查库', async () => {
  const fake = fakeEpic({ disabled: ['ios', 'android'], owned: [{ catalogItemId: 'game-a' }] })
  const tok = await pollDeviceLogin(await startDeviceLogin({ fetchImpl: fake.fetchImpl }), { fetchImpl: fake.fetchImpl, wait: noWait })
  const auth = await createDeviceAuth(tok, { fetchImpl: fake.fetchImpl })
  assert.equal(auth.client, 'switch')
  const lt = await launcherToken(auth, { fetchImpl: fake.fetchImpl })
  assert.ok((await fetchOwnedItems(lt, { fetchImpl: fake.fetchImpl })).has('game-a'))
})

test('客户端全被停用：报 client_disabled，不当成账号失效', async () => {
  const fake = fakeEpic({ disabled: ['ios', 'android', 'switch'] })
  await assert.rejects(createDeviceAuth({ access_token: 'switch-user', account_id: 'acc1' }, { fetchImpl: fake.fetchImpl, clients: ['android'] }), { code: 'EPIC_CLIENT_DISABLED' })
})

test('当初建长期登录的客户端后来被停用：提示重新登录', async () => {
  const fake = fakeEpic({ disabled: ['ios'] })
  fake.deviceAuthClient = 'ios'
  await assert.rejects(launcherToken({ accountId: 'acc1', deviceId: 'dev1', secret: 'sec1', client: 'ios' }, { fetchImpl: fake.fetchImpl }), { code: 'EPIC_AUTH_INVALID', message: /重新登录/ })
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
  const fake = fakeEpic({ owned: [...many, { catalogItemId: 'game-a' }, { catalogItemId: 'gone', active: false }] })
  fake.deviceAuthClient = 'android'
  const { fetchImpl } = fake
  const tok = await launcherToken({ accountId: 'acc1', deviceId: 'dev1', secret: 'sec1' }, { fetchImpl })
  assert.equal(tok.accessToken, 'launcher')
  const owned = await fetchOwnedItems(tok, { fetchImpl })
  assert.equal(owned.size, 1001)
  assert.ok(owned.has('game-a'))
  assert.ok(!owned.has('gone'), '失效的权益不算')
})

test('改了密码 / 撤销了：报 EPIC_AUTH_INVALID', async () => {
  const fake = fakeEpic({ deadSecret: true })
  fake.deviceAuthClient = 'android'
  const { fetchImpl } = fake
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
  assert.equal(saved[0].client, 'android', '记下 deviceAuth 建在哪个客户端上')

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
  await addAccount('epic', { accountId: 'acc1', deviceId: 'dev1', secret: 'sec1', client: 'android', name: '主号' }, env)
  const fake = fakeEpic({ owned: [{ catalogItemId: 'other' }], promo: PROMO })
  fake.deviceAuthClient = 'android'
  const { fetchImpl } = fake
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  const panel = await p.panel()
  assert.equal(panel.epic.current[0].claimed, false)
  assert.deepEqual(panel.epic.current[0].missingFor, ['主号'], '用本机的备注名，不被 Epic 昵称覆盖')
  assert.equal(panel.epic.country, 'US', '按登录账号注册的地区判断锁区')
  assert.ok(fake.calls.some(c => c.path.endsWith('/freeGamesPromotions')), '拉了促销列表')
  assert.equal((await p.run({ trigger: 'manual' })).outcome, OUTCOME.TO_CLAIM)
}))

test('登录失效：提示重新登录，手动标记照样能用', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'acc1', deviceId: 'dev1', secret: 'old', client: 'android', name: '主号' }, env)
  const fake = fakeEpic({ promo: PROMO })
  fake.deviceAuthClient = 'android'
  const { fetchImpl } = fake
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

/**
 * 两个账号、两个地区：美区号 us1、国区号 cn1。
 * 全球列表有 offer1（都能领）和 locked（国区商店没有）；国区列表只有 offer1。
 */
function twoRegionEpic({ owned = {} } = {}) {
  const game = (id, item) => ({
    id, namespace: `ns-${id}`, title: id, items: [{ id: item }],
    promotions: { promotionalOffers: [{ promotionalOffers: [{ startDate: '2026-12-03T16:00:00.000Z', endDate: '2026-12-10T16:00:00.000Z', discountSetting: { discountPercentage: 0 } }] }] },
  })
  const list = els => ({ data: { Catalog: { searchStore: { elements: els } } } })
  const all = list([game('offer1', 'item1'), game('locked', 'itemL')])
  const cn = list([game('offer1', 'item1')])
  const country = { us1: 'US', cn1: 'CN' }
  const promoCalls = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : {}
    const bearer = ((init.headers && init.headers.Authorization) || '').replace(/^bearer /, '')
    if (u.pathname.endsWith('/freeGamesPromotions')) {
      const c = u.searchParams.get('country') || ''
      promoCalls.push(c)
      return reply(200, c === 'CN' ? cn : all)
    }
    if (u.pathname.endsWith('/oauth/token')) {
      if (form.grant_type === 'device_auth') return reply(200, { access_token: `dev-${form.account_id}`, account_id: form.account_id })
      if (form.grant_type === 'exchange_code') {
        const acc = form.exchange_code.replace(/^ex-dev-/, '')
        return reply(200, { access_token: `launcher-${acc}`, account_id: acc })
      }
    }
    if (u.pathname.endsWith('/oauth/exchange')) return reply(200, { code: `ex-${bearer}` })
    const ent = /\/account\/(\w+)\/entitlements$/.exec(u.pathname)
    if (ent) return reply(200, Number(u.searchParams.get('start')) ? [] : (owned[ent[1]] || []).map(id => ({ catalogItemId: id })))
    const acc = /\/public\/account\/(\w+)$/.exec(u.pathname)
    if (acc) return reply(200, { id: acc[1], country: country[acc[1]] })
    return reply(404, { errorCode: 'errors.com.epicgames.common.not_found' })
  }
  return { fetchImpl, promoCalls }
}

test('不同地区的几个账号：各按各的地区判断，锁区的号不拖累别的号', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'us1', deviceId: 'd', secret: 's', client: 'android', name: '美区号' }, env)
  await addAccount('epic', { accountId: 'cn1', deviceId: 'd', secret: 's', client: 'android', name: '国区号' }, env)
  const fake = twoRegionEpic({ owned: { us1: ['item1'], cn1: [] } })
  const p = createEpicProvider({ env, fetchImpl: fake.fetchImpl, now: () => NOW })
  const panel = await p.panel()
  assert.deepEqual([...new Set(fake.promoCalls)].sort(), ['', 'CN', 'US'], '全球 + 两个账号各自的地区都拉了')
  assert.match((await p.account()).detail, /美区号（美区）、国区号（国区）/)

  const offer1 = panel.epic.current.find(g => g.offerId === 'offer1')
  assert.deepEqual(offer1.ownedBy, ['美区号'])
  assert.deepEqual(offer1.missingFor, ['国区号'])
  assert.equal(offer1.claimed, false)
  assert.equal(offer1.multi, true)

  const locked = panel.epic.current.find(g => g.offerId === 'locked')
  assert.equal(locked.regionLocked, undefined, '美区号能领，就不算整体锁区')
  assert.deepEqual(locked.lockedFor, ['国区号（国区）'])
  assert.deepEqual(locked.missingFor, ['美区号'], '只等能领的那个号')
  assert.equal(panel.today.points, 2)
  assert.deepEqual(offer1.perAccount, [
    { accountId: 'us1', name: '美区号', region: '美区', state: 'owned' },
    { accountId: 'cn1', name: '国区号', region: '国区', state: 'missing' },
  ])
  assert.deepEqual(locked.perAccount.map(a => a.state), ['missing', 'locked'])
  // 提醒里写明是哪个号还没领
  const r = await p.run({ trigger: 'auto' })
  assert.equal(r.outcome, OUTCOME.TO_CLAIM)
  assert.match(r.message, /《offer1》（国区号）/)
  assert.match(r.message, /《locked》（美区号）/)
  // 「最近几周」按号计数：美区号 2 款里领了 1，国区号能领的只有 1 款、没领
  assert.deepEqual(panel.epic.history[0].accounts, [{ name: '美区号', got: 1, total: 2 }, { name: '国区号', got: 0, total: 1 }])

  // 美区号把锁区那款领了、国区号把 offer1 领了：全部算领完，锁区的国区号不拖后腿
  const done = twoRegionEpic({ owned: { us1: ['item1', 'itemL'], cn1: ['item1'] } })
  const p2 = createEpicProvider({ env, fetchImpl: done.fetchImpl, now: () => NOW })
  const panel2 = await p2.panel()
  assert.ok(panel2.epic.current.every(g => g.claimed))
  assert.deepEqual(panel2.epic.history[0].accounts, [{ name: '美区号', got: 2, total: 2 }, { name: '国区号', got: 1, total: 1 }], '领完之后记录跟着更新')
  assert.equal((await p2.run({ trigger: 'auto' })).outcome, OUTCOME.ALREADY)
}))

test('环境变量强制地区：所有账号都按它算', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'us1', deviceId: 'd', secret: 's', client: 'android', name: '美区号' }, env)
  const fake = twoRegionEpic()
  const p = createEpicProvider({ env: { ...env, DSH_CHECKIN_ALL_EPIC_COUNTRY: 'CN' }, fetchImpl: fake.fetchImpl, now: () => NOW })
  const panel = await p.panel()
  assert.deepEqual([...new Set(fake.promoCalls)].sort(), ['', 'CN'])
  assert.equal(panel.epic.current.find(g => g.offerId === 'locked').regionLocked, 'CN')
}))

test('「再加一个账号」登到的还是原来那个号：不重复加，告诉面板没有新增', () => withHome(async (env) => {
  const fake = fakeEpic({ pendingPolls: 0, promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl: fake.fetchImpl, now: () => NOW })
  const login = async () => {
    await p.loginStart()
    for (let i = 0; i < 20; i += 1) {
      const r = await p.loginWait({ timeoutMs: 200 })
      if (r.ok) return r
    }
    throw new Error('登录没完成')
  }
  assert.equal((await login()).existing, false, '第一次是新加')
  const again = await login()
  assert.equal(again.existing, true, '同一个号再登一次')
  assert.equal(again.account, '玩家一号')
  assert.equal((await listAccounts('epic', env)).length, 1)
}))

test('VPS 被 Epic 拦（403 + 一页 HTML）：报看得懂的话，不是一坨 HTML', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => '<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center></body></html>' })
  await assert.rejects(startDeviceLogin({ fetchImpl }), (error) => {
    assert.equal(error.code, 'EPIC_BLOCKED')
    assert.match(error.message, /VPS/)
    assert.doesNotMatch(error.message, /<html>/)
    return true
  })
})

test('加第二个号：用干净窗口打开确认页，登录完留给这个号当专用窗口', () => withHome(async (env) => {
  const opened = []
  let closed = 0
  const kept = []
  const openWindow = async (url) => { opened.push(url); return { close: async () => { closed += 1 }, keepFor: async (id) => { kept.push(id) } } }
  const fake = fakeEpic({ pendingPolls: 0, promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl: fake.fetchImpl, now: () => NOW, openWindow })

  const plain = await p.loginStart()
  assert.equal(plain.cleanWindow, false, '第一次登录不开窗口，用平时的浏览器')
  assert.equal(opened.length, 0)
  p.cancelLogin()

  const info = await p.loginStart({ clean: true })
  assert.equal(info.cleanWindow, true)
  assert.deepEqual(opened, ['https://www.epicgames.com/activate?userCode=ABCD1234'])
  let r
  for (let i = 0; i < 20 && !(r && r.ok); i += 1) r = await p.loginWait({ timeoutMs: 200 })
  assert.equal(r.ok, true)
  assert.deepEqual(kept, ['acc1'], '登录成功：窗口留给这个号')
  assert.equal(closed, 0, '留下了就不删')
}))

test('开不了干净窗口（没装 Chrome）：照样能登录，告诉面板原因', () => withHome(async (env) => {
  const openWindow = async () => { throw new Error('这台机器上没找到 Chrome / Edge') }
  const fake = fakeEpic({ pendingPolls: 0, promo: PROMO })
  const p = createEpicProvider({ env, fetchImpl: fake.fetchImpl, now: () => NOW, openWindow })
  const info = await p.loginStart({ clean: true })
  assert.equal(info.cleanWindow, false)
  assert.match(info.windowError, /没找到 Chrome/)
  assert.equal(info.userCode, 'ABCD1234')
  p.cancelLogin()
}))

test('用某个号的专用窗口领：只认列表里的游戏和插件里的号，地址插件自己拼', () => withHome(async (env) => {
  await addAccount('epic', { accountId: 'us1', deviceId: 'd', secret: 's', client: 'android', name: '美区号' }, env)
  const opened = []
  const openAccount = async (accountId, url, opts) => {
    const firstTime = opened.length === 0
    opened.push([accountId, url, opts])
    return { firstTime, needLogin: firstTime }
  }
  const fake = twoRegionEpic()
  const p = createEpicProvider({ env, fetchImpl: fake.fetchImpl, now: () => NOW, openAccount })
  await p.panel()
  const r = await p.openClaim('locked', 'us1')
  assert.equal(r.ok, true)
  assert.equal(r.firstTime, true, '第一次用：要先在窗口里登录')
  assert.equal(r.needLogin, true)
  // 打开的是游戏商店页（不是结账页：专用窗口里直接开结账页 Epic 会回 400）
  assert.equal(opened[0][0], 'us1')
  assert.equal(opened[0][1], 'https://store.epicgames.com/zh-CN/free-games')
  const loginUrl = 'https://www.epicgames.com/id/login?' + new URLSearchParams({
    lang: 'zh-CN',
    noHostRedirect: 'true',
    redirectUrl: 'https://store.epicgames.com/zh-CN/free-games',
    client_id: '875a3b57d3a640a6b7f9b4e883463ab4',
  })
  assert.equal(opened[0][2].firstTimeUrl, loginUrl, '第一次用：先开登录页，登完跳回游戏页')
  assert.equal(r.claimUrl, 'https://store.epicgames.com/purchase?offers=1-ns-locked-locked')
  const second = await p.openClaim('locked', 'us1')
  assert.equal(second.firstTime, false)
  await assert.rejects(p.openClaim('nope', 'us1'), { code: 'EPIC_UNKNOWN_GAME' })
  await assert.rejects(p.openClaim('locked', 'ghost'), { code: 'EPIC_UNKNOWN_ACCOUNT' })
}))

test('登录页地址照抄国区商店：带 lang=zh-CN、client_id，回跳地址保留 /zh-CN/（登完回国区商店）', () => {
  const url = epicLoginUrl('https://store.epicgames.com/zh-CN/p/my-time-at-sandrock')
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, 'https://www.epicgames.com/id/login')
  assert.equal(u.searchParams.get('lang'), 'zh-CN')
  assert.equal(u.searchParams.get('noHostRedirect'), 'true')
  assert.equal(u.searchParams.get('client_id'), '875a3b57d3a640a6b7f9b4e883463ab4')
  assert.equal(u.searchParams.get('redirectUrl'), 'https://store.epicgames.com/zh-CN/p/my-time-at-sandrock')
})

test('专用窗口里登录着没有：看 Cookies 里的 EPIC_SSO / EPIC_BEARER_TOKEN / EPIC_SSO_RM 过没过期', async () => {
  const { profileEpicLogin } = await import('../lib/providers/epic.js')
  const { mkdtemp, mkdir: mk, rm: rmrf } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const root = await mkdtemp(join(tmpdir(), 'dsh-epic-cookie-'))
  try {
    assert.equal(await profileEpicLogin(join(root, 'nope')), false, '连窗口目录都没有 = 没登录')
    const dir = join(root, 'us1')
    await mk(join(dir, 'Default'), { recursive: true })
    let DatabaseSync
    try { ({ DatabaseSync } = await import('node:sqlite')) } catch { return }
    const db = new DatabaseSync(join(dir, 'Default', 'Cookies'))
    try {
      db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, expires_utc INTEGER)')
      const ins = db.prepare('INSERT INTO cookies (host_key, name, expires_utc) VALUES (?, ?, ?)')
      const chromeTime = (ms) => String((BigInt(Math.trunc(ms)) + 11644473600000n) * 1000n)
      assert.equal(await profileEpicLogin(dir), false, '空库 = 没登录')
      ins.run('.epicgames.com', 'EPIC_SSO', chromeTime(Date.now() - 3600_000))
      assert.equal(await profileEpicLogin(dir), false, '过期的 EPIC_SSO 不算登录')
      ins.run('.epicgames.com', 'EPIC_SSO', chromeTime(Date.now() + 3600_000))
      assert.equal(await profileEpicLogin(dir), true, '没过期的 EPIC_SSO = 登录着')
      const db2dir = join(root, 'cn1')
      await mk(join(db2dir, 'Default'), { recursive: true })
      const db2 = new DatabaseSync(join(db2dir, 'Default', 'Cookies'))
      try {
        db2.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, expires_utc INTEGER)')
        db2.prepare('INSERT INTO cookies (host_key, name, expires_utc) VALUES (?, ?, ?)')
          .run('.epicgames.com', 'EPIC_SSO_RM', chromeTime(Date.now() + 2 * 365 * 24 * 3600_000))
        assert.equal(await profileEpicLogin(db2dir), true, '「记住我」EPIC_SSO_RM 没过期也算登录着（商店能自己续会话）')
      } finally {
        db2.close()
      }
    } finally {
      db.close()
    }
  } finally {
    await rmrf(root, { recursive: true, force: true })
  }
})

test('号删掉了：它的专用窗口 profile 下次读列表时清掉；正在加号的 pending 不动', () => withHome(async (env) => {
  const { accountProfileDir, epicBrowserDir } = await import('../lib/providers/epic.js')
  const { mkdir: mk, readdir: rd } = await import('node:fs/promises')
  await addAccount('epic', { accountId: 'us1', deviceId: 'd', secret: 's', client: 'android', name: '美区号' }, env)
  await mk(accountProfileDir('us1', env), { recursive: true })
  await mk(accountProfileDir('gone', env), { recursive: true })
  await mk(join(epicBrowserDir(env), 'pending-abcd'), { recursive: true })
  const p = createEpicProvider({ env, fetchImpl: twoRegionEpic().fetchImpl, now: () => Date.now() })
  await p.panel()
  assert.deepEqual((await rd(epicBrowserDir(env))).sort(), ['pending-abcd', 'us1'])
}))
