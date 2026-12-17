import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  claimUrl, createEpicProvider, formatBeijing, mergeRegion, mysteryInfo, pageSlug, parseFreeGames, promoUrl, regionName, weeklyHistory,
} from '../lib/providers/epic.js'
import { NEEDS_USER_OUTCOMES, OUTCOME } from '../lib/providers/base.js'
import { isSettled } from '../lib/store.js'

const NOW = Date.parse('2026-12-09T18:00:00Z') // 北京 12/10 02:00

const promo = (start, end, pct) => [{ promotionalOffers: [{ startDate: start, endDate: end, discountSetting: { discountType: 'PERCENTAGE', discountPercentage: pct } }] }]

function el(id, title, extra = {}) {
  return {
    id, title, namespace: `ns-${id}`, offerType: 'BASE_GAME',
    keyImages: [{ type: 'Thumbnail', url: `https://img/${id}-thumb.jpg` }, { type: 'OfferImageWide', url: `https://img/${id}-wide.jpg` }],
    price: { totalPrice: { discountPrice: 0, originalPrice: 5600, fmtPrice: { originalPrice: '¥56.00' } } },
    offerMappings: [{ pageSlug: `${id}-page`, pageType: 'productHome' }],
    promotions: null,
    ...extra,
  }
}

const FIXTURE = {
  data: { Catalog: { searchStore: { elements: [
    // 本周免费
    el('free1', 'Strange Antiquities', { promotions: { promotionalOffers: promo('2026-12-03T16:00:00.000Z', '2026-12-10T16:00:00.000Z', 0), upcomingPromotionalOffers: [] } }),
    // 普通打折，不算
    el('sale', 'TerraScape', { promotions: { promotionalOffers: promo('2026-11-21T16:00:00.000Z', '2026-12-21T16:00:00.000Z', 70), upcomingPromotionalOffers: [] } }),
    // 下周免费
    el('next1', 'Next Week Game', { offerMappings: [], catalogNs: { mappings: [{ pageSlug: 'next-week', pageType: 'productHome' }] }, promotions: { promotionalOffers: [], upcomingPromotionalOffers: promo('2026-12-10T16:00:00.000Z', '2026-12-17T16:00:00.000Z', 0) } }),
    // 下周只是打折，不算
    el('upsale', 'Upcoming Sale', { promotions: { promotionalOffers: [], upcomingPromotionalOffers: promo('2026-12-10T16:00:00.000Z', '2027-01-07T16:00:00.000Z', 20) } }),
    // 免费窗口已经过了
    el('old', 'Last Week', { promotions: { promotionalOffers: promo('2026-11-26T16:00:00.000Z', '2026-12-03T16:00:00.000Z', 0), upcomingPromotionalOffers: [] } }),
    // 没有 promotions
    el('plain', 'Plain'),
  ] } } },
}

function fakeFetch(json, calls = []) {
  return async (url) => {
    calls.push(url)
    return { ok: true, status: 200, json: async () => json }
  }
}

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'epic-test-'))
  try {
    return await fn({ ...process.env, DSH_CHECKIN_ALL_HOME: home }, home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('只挑「0 折」且在时间窗内的游戏；打折的、过期的都不算', () => {
  const { current, upcoming } = parseFreeGames(FIXTURE, NOW)
  assert.deepEqual(current.map(g => g.offerId), ['free1'])
  assert.deepEqual(upcoming.map(g => g.offerId), ['next1'])
  const g = current[0]
  assert.equal(g.title, 'Strange Antiquities')
  assert.equal(g.image, 'https://img/free1-wide.jpg', '优先宽图')
  assert.equal(g.originalPrice, '¥56.00')
  assert.equal(g.endDate, '2026-12-10T16:00:00.000Z')
  assert.equal(g.claimUrl, 'https://store.epicgames.com/purchase?offers=1-ns-free1-free1')
  assert.equal(g.pageUrl, 'https://store.epicgames.com/zh-CN/p/free1-page')
  assert.equal(upcoming[0].pageUrl, 'https://store.epicgames.com/zh-CN/p/next-week')
})

test('换周那一刻：下周的变成本周的', () => {
  const { current, upcoming } = parseFreeGames(FIXTURE, Date.parse('2026-12-10T16:00:00.000Z'))
  assert.deepEqual(current.map(g => g.offerId), ['next1'])
  assert.deepEqual(upcoming, [])
})

test('商店页 slug：hex 的 urlSlug 不能用，退回免费游戏页', () => {
  assert.equal(pageSlug({ productSlug: 'ghostrunner-2/home' }), 'ghostrunner-2')
  assert.equal(pageSlug({ urlSlug: 'a9152a8924cc4e438f0e61106ec02f7d' }), '')
  assert.equal(pageSlug({ urlSlug: 'luftrausers' }), 'luftrausers')
  const { current } = parseFreeGames({ data: { Catalog: { searchStore: { elements: [
    { ...el('x', 'X', { offerMappings: [], urlSlug: 'a9152a8924cc4e438f0e61106ec02f7d' }), promotions: { promotionalOffers: promo('2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z', 0) } },
  ] } } } }, NOW)
  assert.equal(current[0].pageUrl, 'https://store.epicgames.com/zh-CN/free-games')
})

test('神秘游戏未揭晓的占位 slug「[]」：不拼 /p/[]，退回免费游戏页', () => {
  assert.equal(pageSlug({ offerMappings: [{ pageSlug: '[]', pageType: 'productHome' }] }), '')
  assert.equal(pageSlug({ offerMappings: [{ pageSlug: '[]', pageType: 'productHome' }], catalogNs: { mappings: [{ pageSlug: 'real-game', pageType: 'productHome' }] } }), 'real-game')
  assert.equal(pageSlug({ productSlug: '[]' }), '')
  assert.equal(pageSlug({ urlSlug: '[]' }), '')
  const { current } = parseFreeGames({ data: { Catalog: { searchStore: { elements: [
    { ...el('m3', 'Mystery Game 3', { offerMappings: [{ pageSlug: '[]', pageType: 'productHome' }], urlSlug: '[]' }), promotions: { promotionalOffers: promo('2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z', 0) } },
  ] } } } }, NOW)
  assert.equal(current[0].pageUrl, 'https://store.epicgames.com/zh-CN/free-games')
})

test('格式看不懂就报错，不当成「本周没有」', () => {
  assert.throws(() => parseFreeGames({ data: {} }, NOW), { code: 'EPIC_BAD_RESPONSE' })
})

test('链接与时间格式', () => {
  assert.equal(claimUrl('a b', 'c'), 'https://store.epicgames.com/purchase?offers=1-a%20b-c')
  assert.match(promoUrl('CN'), /freeGamesPromotions\?locale=zh-CN&country=CN&allowCountries=CN$/)
  assert.equal(formatBeijing('2026-12-10T16:00:00.000Z'), '12/11 周五 00:00')
})

test('to_claim 不算「今天签完」，但也不按失败重试', () => {
  assert.ok(NEEDS_USER_OUTCOMES.has(OUTCOME.TO_CLAIM))
  assert.ok(isSettled({ outcome: OUTCOME.TO_CLAIM }))
})

test('没领 → 待领取（新游戏只提醒一次）；点「我领好了」→ 本周已领', () => withHome(async (env, home) => {
  const p = createEpicProvider({ env, fetchImpl: fakeFetch(FIXTURE), now: () => NOW })
  assert.equal((await p.account()).loggedIn, true)
  assert.equal(p.noLogin, true)

  const r1 = await p.run({ trigger: 'auto' })
  assert.equal(r1.outcome, OUTCOME.TO_CLAIM)
  assert.equal(r1.ok, true)
  assert.equal(r1.notify, true)
  assert.match(r1.message, /Strange Antiquities/)

  const r2 = await p.run({ trigger: 'auto' })
  assert.equal(r2.outcome, OUTCOME.TO_CLAIM)
  assert.equal(r2.notify, false, '同一款不重复提醒')

  const panel1 = await p.panel()
  assert.equal(panel1.today.status, 2)
  assert.equal(panel1.epic.current[0].claimed, false)
  assert.equal(panel1.epic.upcoming[0].title, 'Next Week Game')

  await p.mark('free1', true)
  const r3 = await p.run({ trigger: 'auto' })
  assert.equal(r3.outcome, OUTCOME.ALREADY)
  const panel2 = await p.panel()
  assert.equal(panel2.today.status, 3)
  assert.equal(panel2.epic.current[0].claimed, true)

  const saved = JSON.parse(await readFile(join(home, 'epic.json'), 'utf8'))
  assert.equal(saved.claimed.free1.title, 'Strange Antiquities')

  await p.mark('free1', false)
  assert.equal((await p.run({ trigger: 'auto' })).outcome, OUTCOME.TO_CLAIM)
}))

test('不在列表里的游戏不让标记', () => withHome(async (env) => {
  const p = createEpicProvider({ env, fetchImpl: fakeFetch(FIXTURE), now: () => NOW })
  await assert.rejects(p.mark('nope', true), { code: 'EPIC_UNKNOWN_GAME' })
}))

test('这周没有免费游戏 → no_task（不是故障）', () => withHome(async (env) => {
  const empty = { data: { Catalog: { searchStore: { elements: [] } } } }
  const p = createEpicProvider({ env, fetchImpl: fakeFetch(empty), now: () => NOW })
  const r = await p.run({ trigger: 'auto' })
  assert.equal(r.outcome, OUTCOME.NO_TASK)
  assert.equal((await p.panel()).today.status, 4)
}))

test('促销列表缓存 10 分钟；手动检查强制刷新', () => withHome(async (env) => {
  const calls = []
  let t = NOW
  const p = createEpicProvider({ env, fetchImpl: fakeFetch(FIXTURE, calls), now: () => t })
  // 每次拉两份：全球 + 国区
  await p.panel()
  await p.panel()
  assert.equal(calls.length, 2)
  assert.ok(!String(calls[0]).includes('country='), '第一份是全球列表')
  assert.ok(String(calls[1]).includes('country=CN'), '第二份是国区列表')
  await p.run({ trigger: 'manual' })
  assert.equal(calls.length, 4)
  t += 11 * 60_000
  await p.panel()
  assert.equal(calls.length, 6)
}))

test('接口挂了就报错，交给调度器退避重试', () => withHome(async (env) => {
  const p = createEpicProvider({ env, fetchImpl: async () => ({ ok: false, status: 503 }), now: () => NOW })
  await assert.rejects(p.run({ trigger: 'auto' }), { code: 'EPIC_HTTP' })
}))

test('Epic 总开关：默认开；关掉后不自动检查，「全部签一次」也不带它', () => withHome(async (env) => {
  const { DEFAULT_CONFIG, loadConfig, saveConfig, providerConfig } = await import('../lib/store.js')
  const { Runner } = await import('../lib/runner.js')
  assert.equal(DEFAULT_CONFIG.epic, true)
  assert.equal(providerConfig(await loadConfig(env), 'epic').enabled, true)

  const off = await saveConfig({ epic: false }, env)
  assert.equal(off.epic, false)
  assert.equal(providerConfig(off, 'epic').enabled, false, '关掉后调度器不碰它')
  assert.equal(providerConfig({ ...off, providers: { epic: { enabled: true } } }, 'epic').enabled, false, '单独设置也盖不过总开关')
  assert.equal(providerConfig(off, 'lingxi').enabled, true, '别的服务不受影响')

  const runner = new Runner({ env })
  const seen = []
  runner.run = async (id) => { seen.push(id); return { ok: true, provider: id } }
  await runner.runAll({ trigger: 'manual' })
  assert.ok(!seen.includes('epic'))
  assert.ok(seen.includes('lingxi'))

  const on = await saveConfig({ epic: 'yes' }, env)
  assert.equal(on.epic, true, '只有明确的 false 才算关')
}))

test('「最近几周」按每轮开始日期分组，新的在前，最多 8 周', () => {
  const h = {}
  for (let i = 0; i < 10; i += 1) {
    const start = new Date(Date.parse('2026-10-01T16:00:00Z') + i * 7 * 86400_000)
    h[`g${i}`] = { title: `Game ${i}`, startDate: start.toISOString(), endDate: new Date(start.getTime() + 7 * 86400_000).toISOString(), claimed: i % 2 === 0 }
  }
  h.g9b = { ...h.g9, title: 'Game 9b', claimed: false }
  const weeks = weeklyHistory(h)
  assert.equal(weeks.length, 8)
  assert.equal(weeks[0].week, '2026-12-04', '按北京时间算那一轮哪天开始')
  assert.deepEqual(weeks[0].games.map(g => g.title), ['Game 9', 'Game 9b'])
  assert.equal(weeks[0].claimed, 0)
  assert.equal(weeks[1].claimed, 1)
})

test('每周送了啥、领没领会记下来，换周后还在', () => withHome(async (env) => {
  let t = NOW
  let promo = FIXTURE
  const p = createEpicProvider({ env, fetchImpl: async () => ({ ok: true, status: 200, json: async () => promo }), now: () => t })
  let panel = await p.panel()
  assert.equal(panel.epic.history.length, 1)
  assert.equal(panel.epic.history[0].games[0].title, 'Strange Antiquities')
  assert.equal(panel.epic.history[0].claimed, 0)
  await p.mark('free1', true)
  panel = await p.panel()
  assert.equal(panel.epic.history[0].claimed, 1)

  // 换周：本周变成 next1，上周的记录还在
  t = Date.parse('2026-12-11T00:00:00Z')
  panel = await p.panel({ force: true })
  assert.deepEqual(panel.epic.current.map(g => g.offerId), ['next1'])
  assert.deepEqual(panel.epic.history.map(w => w.games.map(g => g.title)), [['Next Week Game'], ['Strange Antiquities']])
  assert.equal(panel.epic.history[1].claimed, 1)
}))

test('神秘游戏揭晓前原价是 0：不显示原价', () => {
  const el = {
    title: 'Mystery Game 2', namespace: 'ns', id: 'm2', keyImages: [],
    price: { totalPrice: { originalPrice: 0, discountPrice: 0, fmtPrice: { originalPrice: '0' } } },
    promotions: { promotionalOffers: [], upcomingPromotionalOffers: [{ promotionalOffers: [{ startDate: '2026-12-17T16:00:00.000Z', endDate: '2026-12-18T16:00:00.000Z', discountSetting: { discountPercentage: 0 } }] }] },
  }
  const { upcoming } = parseFreeGames({ data: { Catalog: { searchStore: { elements: [el] } } } }, Date.parse('2026-12-10T17:00:00Z'))
  assert.equal(upcoming.length, 1)
  assert.equal(upcoming[0].originalPrice, '')
})

/** 全球列表和国区列表不一样：country=CN 的请求回 cn，别的回 global */
function regionFetch(global, cn, calls = []) {
  return async (url) => {
    calls.push(url)
    return { ok: true, status: 200, json: async () => (String(url).includes('country=CN') ? cn : global) }
  }
}

const LOCKED_GLOBAL = {
  data: { Catalog: { searchStore: { elements: [
    ...FIXTURE.data.Catalog.searchStore.elements,
    el('skull', 'Skull and Bones Deluxe Edition', { promotions: { promotionalOffers: promo('2026-12-09T16:00:00.000Z', '2026-12-16T16:00:00.000Z', 0), upcomingPromotionalOffers: [] } }),
  ] } } },
}

test('锁区：只在全球列表里的也列出来，标国区领不了；不算待领取、不提醒', () => withHome(async (env) => {
  const p = createEpicProvider({ env, fetchImpl: regionFetch(LOCKED_GLOBAL, FIXTURE), now: () => NOW })
  const panel = await p.panel()
  const skull = panel.epic.current.find(g => g.offerId === 'skull')
  assert.equal(skull.regionLocked, 'CN')
  assert.equal(panel.epic.current.find(g => g.offerId === 'free1').regionLocked, undefined)
  assert.equal(panel.today.points, 1, '只算能领的那款')
  assert.match(panel.description, /《Skull and Bones Deluxe Edition》 国区商店没有/)
  assert.deepEqual(panel.epic.history[0].games.map(g => g.title), ['Strange Antiquities'], '领不了的不进「最近几周」')

  await p.mark('free1', true)
  const r = await p.run({ trigger: 'auto' })
  assert.equal(r.outcome, 'already_claimed', '能领的都领了就算领完，锁区那款不催')
  // 锁区的也能手动标
  assert.equal((await p.mark('skull', true)).claimed, true)
}))

test('这周只有锁区的游戏：本周没有能领的，不提醒', () => withHome(async (env) => {
  const only = { data: { Catalog: { searchStore: { elements: [LOCKED_GLOBAL.data.Catalog.searchStore.elements.at(-1)] } } } }
  const empty = { data: { Catalog: { searchStore: { elements: [] } } } }
  const p = createEpicProvider({ env, fetchImpl: regionFetch(only, empty), now: () => NOW })
  const panel = await p.panel()
  assert.equal(panel.today.tag, '国区没有')
  assert.equal(panel.today.status, 4)
  assert.equal((await p.run({ trigger: 'auto' })).outcome, 'no_task')
}))

test('环境变量指定地区：按那个地区判断锁区', () => withHome(async (env) => {
  const calls = []
  const p = createEpicProvider({ env: { ...env, DSH_CHECKIN_ALL_EPIC_COUNTRY: 'us' }, fetchImpl: regionFetch(LOCKED_GLOBAL, FIXTURE, calls), now: () => NOW })
  const panel = await p.panel()
  assert.ok(calls.some(u => String(u).includes('country=US')))
  assert.equal(panel.epic.regionName, '美区')
  assert.equal(panel.epic.current.find(g => g.offerId === 'skull').regionLocked, undefined, '美区列表（这里回的是全球那份）里有，不算锁区')
}))

test('地区列表拉不到：只用全球的，不报错', () => withHome(async (env) => {
  const fetchImpl = async url => (String(url).includes('country=') ? { ok: false, status: 503 } : { ok: true, status: 200, json: async () => LOCKED_GLOBAL })
  const p = createEpicProvider({ env, fetchImpl, now: () => NOW })
  const panel = await p.panel()
  assert.equal(panel.epic.current.length, 2)
  assert.ok(panel.epic.current.every(g => !g.regionLocked))
}))

test('mergeRegion：两边都有用地区版，只在地区有的也保留', () => {
  const g = { current: [{ offerId: 'a', title: 'A', endDate: '2026-12-17T00:00:00Z', originalPrice: '$10' }, { offerId: 'b', title: 'B', endDate: '2026-12-17T00:00:00Z' }], upcoming: [] }
  const h = { current: [{ offerId: 'a', title: 'A', endDate: '2026-12-17T00:00:00Z', originalPrice: '¥68' }, { offerId: 'c', title: 'C', endDate: '2026-12-18T00:00:00Z' }], upcoming: [] }
  const m = mergeRegion(g, h, 'CN')
  assert.deepEqual(m.current.map(x => [x.offerId, x.regionLocked || '', x.originalPrice || '']), [['a', '', '¥68'], ['b', 'CN', ''], ['c', '', '']])
  assert.equal(regionName('CN'), '国区')
  assert.equal(regionName('BR'), 'BR 区')
})

test('神秘游戏：认出第几款、是不是假日活动', () => {
  assert.deepEqual(mysteryInfo('Mystery Game 2 - Holiday Sale 2026'), { no: 2, holiday: true })
  assert.deepEqual(mysteryInfo('Mystery Game'), { no: 0, holiday: false })
  assert.equal(mysteryInfo('Skull and Bones'), null)
  const { upcoming } = parseFreeGames({ data: { Catalog: { searchStore: { elements: [
    el('m2', 'Mystery Game 2 - Holiday Sale 2026', { promotions: { promotionalOffers: [], upcomingPromotionalOffers: promo('2026-12-17T16:00:00.000Z', '2026-12-18T16:00:00.000Z', 0) } }),
  ] } } } }, NOW)
  assert.deepEqual(upcoming[0].mystery, { no: 2, holiday: true })
})
