// lib/providers/epic.js — Epic 每周免费游戏（半自动领取）
//
// Epic 每周四美东 11:00（北京时间周五 0:00，夏令时周四 23:00）换一批免费游戏。
// 这里不碰 Epic 的结账接口（有风控和验证码，全自动领取既不稳也容易违反用户协议），只做这几件事：
//
//   1. 每天到点拉一次公开的促销列表，看本周免费的是哪几款（不用登录）：
//        GET https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=zh-CN&country=CN
//   2. 面板列出来，每款一个「去领取」按钮，直接打开 Epic 的结账页
//        https://store.epicgames.com/purchase?offers=1-<namespace>-<offerId>
//      在你自己的浏览器里完成（那里的 Epic 登录状态一直保留着），点一下「下单」就入库。
//   3. 领没领：
//      - 登录了 Epic（设备码，一次登录长期有效，见 epic-login.js）→ 自动查游戏库，领完不用管；
//      - 没登录 → 领完点「我领好了」记一笔。
//      本周的全领了 = 本周已领；有没领的 = 待领取，到点提醒一次。
//
// 「免费」的判定：促销里 discountSetting.discountPercentage === 0（打 0 折 = 免费），且在促销时间窗内。
// 打 20% 折扣那种普通促销不算。
//
// 领取记录存在 ~/.dsh/dsh-checkin-all/epic.json：
//   { claimed:  { <offerId>: { title, at, endDate } },          手动点的「我领好了」
//     notified: { <offerId>: at },                              已经提醒过的
//     history:  { <offerId>: { title, startDate, endDate, claimed, pageUrl } } }  每周送了啥、领没领（面板「最近几周」）

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { editAccounts, listAccounts } from '../checkin-secrets.js'
import { exclusive } from '../lock.js'
import { pluginHome } from '../paths.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'
import { OUTCOME } from './base.js'
import { EpicAuthError, createDeviceAuth, ownedItemsOf, pollDeviceLogin, startDeviceLogin } from './epic-login.js'

const PROMO_ORIGIN = 'https://store-site-backend-static-ipv4.ak.epicgames.com'
const STORE_ORIGIN = 'https://store.epicgames.com'
const TIMEOUT_MS = 20_000
/** 促销列表一周才变一次：面板反复打开时别每次都打 Epic */
const CACHE_MS = 10 * 60_000
/** 游戏库查一次管多久（手动「检查一遍」会强制重查） */
const OWNED_CACHE_MS = 10 * 60_000
/** 领取记录保留多久（促销结束之后） */
const KEEP_MS = 60 * 24 * 3600_000
/** 「最近几周」保留多久、最多列几周 */
const HISTORY_KEEP_MS = 120 * 24 * 3600_000
const HISTORY_WEEKS = 8

export class EpicError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function epicStatePath(env = process.env) {
  return join(pluginHome(env), 'epic.json')
}

/** 地区：决定价格币种和能不能领（有的游戏锁区）。默认国区 */
export function epicCountry(env = process.env) {
  const c = String(env.DSH_CHECKIN_ALL_EPIC_COUNTRY || '').trim().toUpperCase()
  return /^[A-Z]{2}$/.test(c) ? c : 'CN'
}

export function promoUrl(country = 'CN', locale = 'zh-CN') {
  const qs = new URLSearchParams({ locale, country, allowCountries: country })
  return `${PROMO_ORIGIN}/freeGamesPromotions?${qs}`
}

/** 结账页：登录着的浏览器打开就是 0 元下单页 */
export function claimUrl(namespace, offerId) {
  return `${STORE_ORIGIN}/purchase?offers=1-${encodeURIComponent(namespace)}-${encodeURIComponent(offerId)}`
}

/** 商店页的 slug：offerMappings > catalogNs.mappings > productSlug > urlSlug（urlSlug 常常是一串 hex id，不能用） */
export function pageSlug(el) {
  const pick = (list) => {
    if (!Array.isArray(list)) return ''
    const hit = list.find(m => m && m.pageSlug && m.pageType === 'productHome') || list.find(m => m && m.pageSlug)
    return hit ? String(hit.pageSlug) : ''
  }
  const fromOffer = pick(el.offerMappings)
  if (fromOffer) return fromOffer
  const fromNs = pick(el.catalogNs && el.catalogNs.mappings)
  if (fromNs) return fromNs
  if (el.productSlug) return String(el.productSlug).replace(/\/home$/, '')
  if (el.urlSlug && !/^[0-9a-f]{32}$/i.test(el.urlSlug)) return String(el.urlSlug)
  return ''
}

function pageUrl(el, locale = 'zh-CN') {
  const slug = pageSlug(el)
  return slug ? `${STORE_ORIGIN}/${locale}/p/${slug}` : `${STORE_ORIGIN}/${locale}/free-games`
}

function pickImage(el) {
  const imgs = Array.isArray(el.keyImages) ? el.keyImages : []
  for (const type of ['OfferImageWide', 'DieselStoreFrontWide', 'Thumbnail', 'OfferImageTall']) {
    const hit = imgs.find(k => k && k.type === type && k.url)
    if (hit) return String(hit.url)
  }
  return ''
}

/** 促销列表里所有「0 折」的时间窗 */
function freeWindows(groups) {
  const out = []
  for (const g of Array.isArray(groups) ? groups : []) {
    for (const o of (g && Array.isArray(g.promotionalOffers)) ? g.promotionalOffers : []) {
      const pct = o && o.discountSetting ? o.discountSetting.discountPercentage : undefined
      if (pct !== 0) continue
      const start = Date.parse(o.startDate)
      const end = Date.parse(o.endDate)
      if (Number.isFinite(start) && Number.isFinite(end)) out.push({ start, end })
    }
  }
  return out
}

/**
 * 从促销接口的返回里挑出「现在免费」和「即将免费」的游戏。
 * @returns {{ current: object[], upcoming: object[] }}
 */
export function parseFreeGames(json, now = Date.now(), { locale = 'zh-CN' } = {}) {
  const elements = json && json.data && json.data.Catalog && json.data.Catalog.searchStore
    ? json.data.Catalog.searchStore.elements
    : null
  if (!Array.isArray(elements)) {
    throw new EpicError('EPIC_BAD_RESPONSE', 'Epic 促销列表的格式看不懂（接口可能改了）')
  }
  const current = []
  const upcoming = []
  const seen = new Set()
  for (const el of elements) {
    if (!el || !el.id || !el.namespace) continue
    const promos = el.promotions || {}
    const price = el.price && el.price.totalPrice ? el.price.totalPrice : null
    const base = {
      offerId: String(el.id),
      namespace: String(el.namespace),
      title: String(el.title || '未知游戏'),
      offerType: String(el.offerType || ''),
      image: pickImage(el),
      // 神秘游戏揭晓前原价是 0：不显示「原价 0」
      originalPrice: price && price.fmtPrice && Number(price.originalPrice) > 0 ? String(price.fmtPrice.originalPrice || '') : '',
      pageUrl: pageUrl(el, locale),
      claimUrl: claimUrl(el.namespace, el.id),
      // 入库后游戏库里出现的是这些 catalogItemId（捆绑包有好几个）
      items: (Array.isArray(el.items) ? el.items : []).map(i => String((i && i.id) || '')).filter(Boolean),
    }
    // 刚换周那会儿，Epic 的 CDN 缓存常常还把新游戏挂在 upcoming 下面：开始时间已过的也算本周
    const live = [...freeWindows(promos.promotionalOffers), ...freeWindows(promos.upcomingPromotionalOffers)]
      .find(w => w.start <= now && now < w.end)
    if (live) {
      if (seen.has(base.offerId)) continue
      seen.add(base.offerId)
      current.push({ ...base, startDate: new Date(live.start).toISOString(), endDate: new Date(live.end).toISOString() })
      continue
    }
    const next = freeWindows(promos.upcomingPromotionalOffers)
      .filter(w => w.start > now)
      .sort((a, b) => a.start - b.start)[0]
    if (next && !seen.has(`up:${base.offerId}`)) {
      seen.add(`up:${base.offerId}`)
      upcoming.push({ ...base, startDate: new Date(next.start).toISOString(), endDate: new Date(next.end).toISOString() })
    }
  }
  const byEnd = (a, b) => Date.parse(a.endDate) - Date.parse(b.endDate) || a.title.localeCompare(b.title)
  current.sort(byEnd)
  upcoming.sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate) || a.title.localeCompare(b.title))
  return { current, upcoming }
}

/** 北京时间「12/11 周五 00:00」 */
export function formatBeijing(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: CHECKIN_TZ, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d)
  const get = t => (parts.find(p => p.type === t) || {}).value || ''
  return `${get('month')}/${get('day')} ${get('weekday')} ${get('hour')}:${get('minute')}`
}

// ── 领取记录 ──

async function readState(env) {
  try {
    const doc = JSON.parse(await readFile(epicStatePath(env), 'utf8'))
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      return {
        claimed: doc.claimed && typeof doc.claimed === 'object' ? doc.claimed : {},
        notified: doc.notified && typeof doc.notified === 'object' ? doc.notified : {},
        history: doc.history && typeof doc.history === 'object' ? doc.history : {},
      }
    }
  } catch { /* 没有或读不出来都当空的：这里只是本地标记，不是凭据 */ }
  return { claimed: {}, notified: {}, history: {} }
}

async function writeState(env, doc) {
  const file = epicStatePath(env)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`)
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** 读 → 改 → 写，整段加锁；顺手清掉早就过期的记录 */
function editState(env, fn, now = Date.now()) {
  return exclusive(epicStatePath(env), async () => {
    const doc = await readState(env)
    const result = await fn(doc)
    for (const [id, rec] of Object.entries(doc.claimed)) {
      const end = Date.parse(rec && rec.endDate)
      if (Number.isFinite(end) && now - end > KEEP_MS) delete doc.claimed[id]
    }
    for (const [id, at] of Object.entries(doc.notified)) {
      const t = Date.parse(at)
      if (!Number.isFinite(t) || now - t > KEEP_MS) delete doc.notified[id]
    }
    for (const [id, rec] of Object.entries(doc.history)) {
      const end = Date.parse(rec && rec.endDate)
      if (!Number.isFinite(end) || now - end > HISTORY_KEEP_MS) delete doc.history[id]
    }
    await writeState(env, doc)
    return result
  })
}

/**
 * 「最近几周」：按每轮免费的开始日期分组，新的在前。
 * 只有插件见过的那几周（装上之前的不知道）。
 */
export function weeklyHistory(history, { limit = HISTORY_WEEKS } = {}) {
  const groups = new Map()
  for (const [offerId, rec] of Object.entries(history || {})) {
    if (!rec || !rec.startDate) continue
    const key = beijingDayKey(new Date(rec.startDate))
    if (!groups.has(key)) groups.set(key, { week: key, endDate: String(rec.endDate || ''), startText: formatBeijing(rec.startDate), endText: formatBeijing(rec.endDate), games: [] })
    groups.get(key).games.push({ offerId, title: String(rec.title || ''), claimed: Boolean(rec.claimed), pageUrl: String(rec.pageUrl || '') })
  }
  return [...groups.values()]
    .sort((a, b) => (a.week < b.week ? 1 : a.week > b.week ? -1 : 0))
    .slice(0, limit)
    .map(w => ({ ...w, games: w.games.sort((a, b) => a.title.localeCompare(b.title)), claimed: w.games.filter(g => g.claimed).length }))
}

/** 已登录的 Epic 账号（deviceAuth 三件套） */
async function loadAccounts(env) {
  const list = await listAccounts('epic', env)
  return list
    .filter(a => a && a.accountId && a.deviceId && a.secret)
    .map(a => ({
      id: String(a.id), accountId: String(a.accountId), deviceId: String(a.deviceId), secret: String(a.secret),
      client: String(a.client || ''), name: String(a.name || '') || `账号 #${a.id}`,
    }))
}

/** 这款游戏在这个账号里了吗：所有 catalogItemId 都有才算 */
export function ownsGame(owned, game) {
  return Array.isArray(game.items) && game.items.length > 0 && game.items.every(id => owned.has(id))
}

export function createEpicProvider({ log = () => {}, env = process.env, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  let cache = null // { at, country, data }
  /** accountId → { at, owned:Set, displayName } */
  const ownedCache = new Map()
  /** 正在进行的设备码登录 */
  let pending = null

  const fetchPromos = async ({ force = false } = {}) => {
    const country = epicCountry(env)
    if (!force && cache && cache.country === country && now() - cache.at < CACHE_MS) return cache.data
    let response
    try {
      response = await fetchImpl(promoUrl(country), {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 dsh-checkin-all' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      throw new EpicError('EPIC_NETWORK', `连不上 Epic：${error.message}`)
    }
    if (!response.ok) throw new EpicError('EPIC_HTTP', `Epic 促销列表返回 HTTP ${response.status}`)
    let json
    try { json = await response.json() } catch { throw new EpicError('EPIC_BAD_RESPONSE', 'Epic 促销列表不是 JSON') }
    const data = parseFreeGames(json, now())
    cache = { at: now(), country, data }
    return data
  }

  /** 逐个账号查游戏库（同一家接口，别并发） */
  const checkAccounts = async (accounts, { force = false } = {}) => {
    const out = []
    for (const a of accounts) {
      const hit = ownedCache.get(a.accountId)
      if (!force && hit && now() - hit.at < OWNED_CACHE_MS) {
        out.push({ ...a, ok: true, owned: hit.owned })
        continue
      }
      try {
        // 名字用本机存的（登录时记下的 Epic 昵称，或你改过的备注），不被每次查库覆盖
        const { owned } = await ownedItemsOf(a, { fetchImpl })
        ownedCache.set(a.accountId, { at: now(), owned })
        out.push({ ...a, ok: true, owned })
      } catch (error) {
        ownedCache.delete(a.accountId)
        log(`dsh-checkin-all: [Epic] ${a.name} 读游戏库失败 ${error.message}`, 'warn')
        out.push({ ...a, ok: false, code: error.code || 'error', error: error.message })
      }
    }
    return out
  }

  /** 给每款游戏挂上「领没领」：游戏库里有（所有登录的账号都有）或者手动标过，都算领了 */
  const decorate = (games, doc, checked) => {
    const good = checked.filter(c => c.ok)
    return games.map((g) => {
      const ownedBy = good.filter(c => ownsGame(c.owned, g)).map(c => c.name)
      const missingFor = good.filter(c => !ownsGame(c.owned, g)).map(c => c.name)
      const inLibrary = good.length > 0 && good.length === checked.length && missingFor.length === 0
      const manual = Boolean(doc.claimed[g.offerId])
      return {
        ...g,
        claimed: inLibrary || manual,
        inLibrary,
        manual,
        ownedBy,
        missingFor,
        claimedAt: manual ? doc.claimed[g.offerId].at : '',
        endText: formatBeijing(g.endDate),
        startText: formatBeijing(g.startDate),
      }
    })
  }

  const describe = (current) => {
    if (!current.length) return '这会儿没有免费游戏'
    const left = current.filter(g => !g.claimed)
    if (!left.length) return `本周 ${current.length} 款都领了`
    return `还有 ${left.length} 款没领：${left.map(g => `《${g.title.replace(/^《|》$/g, '')}》`).join('、')}`
  }

  /** 登录有问题的账号，拼成一句提示 */
  const accountTrouble = (checked) => checked
    .filter(c => !c.ok)
    .map(c => (c.code === 'EPIC_AUTH_INVALID' ? `${c.name} 的登录失效了，重新点「登录」` : `${c.name} 查游戏库失败（${String(c.error || '').slice(0, 60)}）`))
    .join('；')

  return {
    id: 'epic',
    name: 'Epic 免费游戏',
    short: 'Epic',
    color: '#0078f2',
    unit: '款',
    timeZoneMode: 'fixed',
    timeZone: CHECKIN_TZ,
    /** 不登录也能用：登录只是让「领没领」自动判断 */
    noLogin: true,

    loadAccounts: () => loadAccounts(env),

    async account() {
      const accounts = await loadAccounts(env)
      if (!accounts.length) {
        return {
          loggedIn: true,
          linked: false,
          label: '未登录 Epic（可选）',
          detail: '登录后自动查游戏库判断领没领；不登录就领完手动点「我领好了」',
        }
      }
      return {
        loggedIn: true,
        linked: true,
        label: '已登录',
        detail: `${accounts.map(a => a.name).join('、')}，长期有效，自动查游戏库`,
      }
    },

    async needsLogin() {
      return false
    },

    async games({ force = false } = {}) {
      const data = await fetchPromos({ force })
      const doc = await readState(env)
      const accounts = await loadAccounts(env)
      // 本周没有没领的游戏就不必查库；有才查
      const checked = data.current.length || data.upcoming.length ? await checkAccounts(accounts, { force }) : []
      const current = decorate(data.current, doc, checked)
      // 记一笔「这周送了啥、领没领」：有变化才写文件，别每次开面板都写
      const changed = current.filter((g) => {
        const h = doc.history[g.offerId]
        return !h || Boolean(h.claimed) !== g.claimed || h.endDate !== g.endDate || h.title !== g.title
      })
      let history = doc.history
      if (changed.length) {
        history = await editState(env, (d) => {
          for (const g of changed) {
            d.history[g.offerId] = { title: g.title, startDate: g.startDate, endDate: g.endDate, claimed: g.claimed, pageUrl: g.pageUrl }
          }
          return d.history
        }, now())
      }
      return {
        history: weeklyHistory(history),
        current,
        upcoming: decorate(data.upcoming, doc, checked),
        country: epicCountry(env),
        accounts: checked.map(c => ({ name: c.name, ok: c.ok, ...(c.ok ? {} : { code: c.code, error: c.error }) })),
        trouble: accountTrouble(checked),
      }
    },

    async panel({ force = false } = {}) {
      const { current, upcoming, country, accounts, trouble, history } = await this.games({ force })
      const day = beijingDayKey(new Date(now()))
      const done = current.length > 0 && current.every(g => g.claimed)
      const status = !current.length ? 4 : done ? 3 : 2
      const today = {
        dayNo: 1, date: day, points: current.length, bonusPoints: 0, status, isToday: true,
        tag: !current.length ? '本周没有' : done ? '本周已领' : '待领取',
      }
      const text = describe(current) + (trouble ? `（${trouble}）` : '')
      return {
        style: 'daily',
        days: [today],
        today,
        claimable: status === 2,
        claimedDays: done ? 1 : 0,
        totalPoints: 0,
        timeZone: CHECKIN_TZ,
        description: text,
        // 这周没有：列表上方已经写了「这会儿没有免费游戏」，下面不再重复（账号有问题照样提示）
        noteText: current.length ? text : trouble,
        epic: { current, upcoming, country, accounts, linked: accounts.length > 0, history },
      }
    },

    /** 每天到点：看一眼本周的领没领。不会替你下单 */
    async run({ trigger = 'manual', dryRun = false } = {}) {
      const startedAt = now()
      const { current, upcoming, trouble } = await this.games({ force: trigger === 'manual' })
      const day = beijingDayKey(new Date(now()))
      const base = { provider: 'epic', trigger, timeZone: CHECKIN_TZ, day, points: 0, games: current, upcoming }
      const message = describe(current) + (trouble ? `；${trouble}` : '')
      if (dryRun) return { ...base, ok: true, outcome: OUTCOME.DRY, message, elapsedMs: now() - startedAt }
      if (!current.length) {
        return { ...base, ok: true, outcome: OUTCOME.NO_TASK, message, elapsedMs: now() - startedAt }
      }
      const left = current.filter(g => !g.claimed)
      if (!left.length) {
        return { ...base, ok: true, outcome: OUTCOME.ALREADY, message, elapsedMs: now() - startedAt }
      }
      // 新出现的没领游戏只提醒一次：别每天都弹「还没领」
      const fresh = await editState(env, (doc) => {
        const ids = left.filter(g => !doc.notified[g.offerId]).map(g => g.offerId)
        for (const id of ids) doc.notified[id] = new Date(now()).toISOString()
        return ids
      }, now())
      log(`dsh-checkin-all: [Epic] ${message}`)
      return {
        ...base,
        ok: true,
        outcome: OUTCOME.TO_CLAIM,
        message,
        notify: fresh.length > 0,
        elapsedMs: now() - startedAt,
      }
    },

    /**
     * 标记「我领好了 / 撤销」。
     * 只接受这周（或下周）列表里真有的游戏，免得记一堆查不到的 id。
     */
    async mark(offerId, claimed = true) {
      const id = String(offerId || '')
      const { current, upcoming } = await fetchPromos()
      const game = [...current, ...upcoming].find(g => g.offerId === id)
      if (!game) throw new EpicError('EPIC_UNKNOWN_GAME', '这款不在本周的免费列表里（可能已经换周了），刷新一下再试')
      await editState(env, (doc) => {
        if (claimed) doc.claimed[id] = { title: game.title, at: new Date(now()).toISOString(), endDate: game.endDate }
        else delete doc.claimed[id]
      }, now())
      return { ok: true, offerId: id, claimed: Boolean(claimed), title: game.title }
    },

    // ── 设备码登录：点「登录」→ 网页上确认 → 存 deviceAuth（长期有效） ──

    async loginStart() {
      if (pending) pending.abort = true
      const device = await startDeviceLogin({ fetchImpl })
      const state = { device, abort: false, done: null, error: null }
      const signal = { get aborted() { return state.abort } }
      // 后台轮询：面板每 3 秒来问一次结果，不用一直挂着请求
      state.promise = (async () => {
        const loginToken = await pollDeviceLogin(device, { fetchImpl, signal })
        const auth = await createDeviceAuth(loginToken, { fetchImpl })
        if (state.abort) throw new EpicAuthError('EPIC_LOGIN_ABORTED', '登录已取消')
        const name = auth.displayName || `Epic ${auth.accountId.slice(0, 6)}`
        // 同一个 Epic 账号再登一次 = 更新那条，不重复加
        await editAccounts('epic', (list) => {
          const entry = { accountId: auth.accountId, deviceId: auth.deviceId, secret: auth.secret, client: auth.client, name, savedAt: new Date(now()).toISOString() }
          const same = list.findIndex(a => a && a.accountId === auth.accountId)
          if (same >= 0) list[same] = { ...list[same], ...entry }
          else list.push(entry)
        }, env)
        ownedCache.delete(auth.accountId)
        log(`dsh-checkin-all: [Epic] ${name} 登录成功，已保存长期登录`)
        return { ok: true, account: name }
      })().then(
        (r) => { state.done = r },
        (error) => {
          state.error = error
          if (error && error.code !== 'EPIC_LOGIN_ABORTED') {
            log(`dsh-checkin-all: [Epic] 登录失败 ${error.code || ''} ${error.epicCode || ''} ${error.message}`, 'warn')
          }
        },
      )
      pending = state
      return {
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        verificationUriComplete: device.verificationUriComplete,
        expiresInSec: device.expiresInSec,
      }
    },

    /** 问一下登录好了没：最多等 timeoutMs（默认 2.5 秒），没好就回 pending */
    async loginWait({ timeoutMs = 2500 } = {}) {
      const state = pending
      if (!state) throw new EpicAuthError('EPIC_NO_PENDING_LOGIN', '没有正在进行的 Epic 登录，先点一次「登录」')
      if (!state.done && !state.error) {
        await Promise.race([state.promise, sleep(Math.max(0, timeoutMs))])
      }
      if (state.done) {
        if (pending === state) pending = null
        return state.done
      }
      if (state.error) throw state.error
      return { ok: false, pending: true, code: 'EPIC_LOGIN_PENDING', message: `在网页上登录 Epic 并确认设备码 ${state.device.userCode}…` }
    },

    cancelLogin() {
      if (pending) {
        pending.abort = true
        pending = null
      }
    },
  }
}

function sleep(ms) {
  return new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })
}
