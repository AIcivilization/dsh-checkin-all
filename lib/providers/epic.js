// lib/providers/epic.js — Epic 每周免费游戏（半自动领取）
//
// Epic 每周四美东 11:00（北京时间周五 0:00，夏令时周四 23:00）换一批免费游戏。
// 这里不碰 Epic 的结账接口（有风控和验证码，全自动领取既不稳也容易违反用户协议），只做这几件事：
//
//   1. 每天到点拉一次公开的促销列表，看本周免费的是哪几款（不用登录）。拉两份：
//        GET https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=zh-CN              全球
//        GET …/freeGamesPromotions?locale=zh-CN&country=CN&allowCountries=CN                                 你的地区
//      有的游戏锁区（比如 2026 假日活动第一款《Skull and Bones》国区列表里没有）：
//      只在全球列表里的也列出来，标「国区商店没有，国区账号可能领不了」。
//      地区按账号算：登录了几个不同地区的账号，就把这几个地区的列表都拉一遍，每个账号各按各的地区判断能不能领。
//      账号的地区 = 环境变量 DSH_CHECKIN_ALL_EPIC_COUNTRY（强制所有账号）> Epic 账号注册的国家 > 国区。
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

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { editAccounts, listAccounts } from '../checkin-secrets.js'
import { exclusive } from '../lock.js'
import { pluginHome } from '../paths.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'
import { OUTCOME } from './base.js'
import { EpicAuthError, createDeviceAuth, ownedItemsOf, pollDeviceLogin, startDeviceLogin } from './epic-login.js'
import { chromeExecutable, closeChrome } from './xiaohuanxiong-login.js'

// ── 每个 Epic 号一个专用浏览器窗口 ──
//
// 「去领取」打开的是你平时的浏览器，那里只登录着一个 Epic 号。几个号（比如国区号 + 美区号）各领各的，
// 就给每个号配一个插件专用的 Chrome profile：~/.dsh/dsh-checkin-all/epic-browser/<accountId>/。
// 加号时用来确认设备码的干净窗口就是它（确认完 Epic 网页上也登录着这个号），登录成功后留下来改名归这个号；
// 之后「用这个号领」就在它里面打开结账页。profile 里是这个号的 Epic 网页登录，目录权限只给自己（0700）。
// 号从插件里删掉，它的 profile 下次读列表时一起删。

export function epicBrowserDir(env = process.env) {
  return join(pluginHome(env), 'epic-browser')
}

/** 这个号的专用 profile 目录（accountId 是一串 hex，保险起见只留安全字符） */
export function accountProfileDir(accountId, env = process.env) {
  return join(epicBrowserDir(env), String(accountId).replace(/[^A-Za-z0-9_-]/g, ''))
}

/**
 * 加第二个号时用的「干净窗口」：Chrome 开一个全新的空 profile（里面没有任何 Epic 登录），
 * 打开设备码确认页。不然 Epic 确认页会直接用你浏览器里已登录的老号确认，等于把老号重登一遍。
 * 返回 { close()：关窗口、删 profile；keepFor(accountId)：关窗口、profile 留给这个号当专用窗口 }。
 */
export async function openCleanWindow(url, { env = process.env } = {}) {
  const exe = chromeExecutable()
  if (!exe) {
    throw new EpicError('EPIC_NO_BROWSER', '这台机器上没找到 Chrome / Edge，开不了干净窗口：用浏览器的无痕（隐私）窗口打开上面的地址，登录要加的那个号')
  }
  const profileDir = join(epicBrowserDir(env), `pending-${randomBytes(4).toString('hex')}`)
  await mkdir(profileDir, { recursive: true, mode: 0o700 })
  const child = spawn(exe, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    '--window-size=560,860',
    url,
  ], { stdio: 'ignore' })
  child.on('error', () => {})
  // DSH 退出时别把窗口留成孤儿
  const onExit = () => { try { child.kill('SIGTERM') } catch { /* 已退出 */ } }
  process.once('exit', onExit)
  let closed = false
  const shut = async () => {
    if (closed) return false
    closed = true
    process.removeListener('exit', onExit)
    // 正常关掉（SIGTERM）Chrome 才会把 cookie 写回磁盘
    await closeChrome({ child, profileDir })
    return true
  }
  return {
    async close() {
      if (await shut()) await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    },
    async keepFor(accountId) {
      if (!(await shut())) return
      const target = accountProfileDir(accountId, env)
      // 这个号已经有专用窗口了（重登一遍）：留老的，临时的删掉
      const had = await stat(target).then(() => true, () => false)
      if (had) {
        await rm(profileDir, { recursive: true, force: true }).catch(() => {})
        return
      }
      await rename(profileDir, target).catch(() => rm(profileDir, { recursive: true, force: true }).catch(() => {}))
    },
  }
}

/**
 * 在某个号的专用窗口里打开游戏页。
 * 窗口里还没登录这个号（第一次用，或者登录态过期了）就先开 Epic 登录页，登完跳回游戏页；
 * 已经登录着就直接开游戏页。
 * 返回 { firstTime, needLogin, url }：firstTime 是没有 profile，needLogin 是这次打开了登录页。
 * 窗口留给你用，DSH 退出也不关。
 */
export async function openAccountWindow(accountId, url, { env = process.env, firstTimeUrl = '' } = {}) {
  const exe = chromeExecutable()
  if (!exe) {
    throw new EpicError('EPIC_NO_BROWSER', '这台机器上没找到 Chrome / Edge（DSH 跑在服务器上时常见），开不了专用窗口')
  }
  const dir = accountProfileDir(accountId, env)
  const firstTime = !(await stat(dir).then(() => true, () => false))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // 第一次用的窗口里还没有这个号的 Epic 登录：直接开结账页会被 Epic 回 400，
  // 所以先开登录页，登完跳回目标页。
  // 窗口早就有、但里面的登录态没了（比如设备码登录那次没把网页登录留下来）也一样：
  // 不先开登录页的话，商店页会自己跳到 /login?state=/p/…（丢了 /zh-CN/，变成外区登录页）。
  let needLogin = firstTime
  if (!firstTime) {
    const logged = await profileEpicLogin(dir)
    if (logged === false) needLogin = true
  }
  const target = needLogin && firstTimeUrl ? firstTimeUrl : url
  const child = spawn(exe, [
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    target,
  ], { stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
  return { firstTime, needLogin, url: target }
}

/**
 * 专用窗口里这个号登录着没有：看 profile 的 Cookies 里有没有没过期的登录 Cookie。
 * EPIC_SSO / EPIC_BEARER_TOKEN 是当前会话（几小时就过期），EPIC_SSO_RM 是「记住我」（两年），
 * 有它商店能自己续上会话，所以也算登录着。
 * true 登录着；false 没登录；null 读不了（Node 太老没有 node:sqlite、库被锁等），调用方自己兜底。
 */
export async function profileEpicLogin(dir, now = Date.now()) {
  let file = ''
  for (const f of [join(dir, 'Default', 'Network', 'Cookies'), join(dir, 'Default', 'Cookies')]) {
    if (await stat(f).then(() => true, () => false)) { file = f; break }
  }
  if (!file) return false
  let DatabaseSync
  try {
    // node:sqlite 还是实验特性，导入时会打 ExperimentalWarning；这里静音一次（和 lingxi.js 一样）
    const orig = process.emitWarning
    process.emitWarning = (warning, ...rest) => {
      const text = typeof warning === 'string' ? warning : (warning && warning.message) || ''
      if (/SQLite is an experimental feature/i.test(text)) return
      return orig.call(process, warning, ...rest)
    }
    try {
      ({ DatabaseSync } = await import('node:sqlite'))
    } finally {
      process.emitWarning = orig
    }
  } catch {
    return null
  }
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
    // expires_utc 是 1601 年起的微秒数，可能超出 JS 安全整数：按字符串取出来用 BigInt 比
    const rows = db.prepare("SELECT name, CAST(expires_utc AS TEXT) AS exp FROM cookies WHERE name IN ('EPIC_SSO', 'EPIC_BEARER_TOKEN', 'EPIC_SSO_RM')").all()
    const nowChrome = BigInt(Math.trunc(now) + 11644473600000) * 1000n
    return rows.some((r) => {
      const exp = BigInt(String(r.exp || '0'))
      return exp === 0n || exp > nowChrome
    })
  } catch {
    return null
  } finally {
    try { db?.close() } catch { /* 已经关了 */ }
  }
}

/** 删掉已经不在插件里的号的专用窗口；pending-*（正在加号）超过一天的也清掉 */
async function pruneProfiles(accounts, env, now) {
  const keep = new Set(accounts.map(a => accountProfileDir(a.accountId, env)))
  const root = epicBrowserDir(env)
  const names = await readdir(root).catch(() => [])
  for (const name of names) {
    const dir = join(root, name)
    if (keep.has(dir)) continue
    if (name.startsWith('pending-')) {
      const st = await stat(dir).catch(() => null)
      if (st && now - st.mtimeMs < 24 * 3600_000) continue
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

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

/** 手动指定的地区（环境变量），没指定返回 '' */
export function epicCountryOverride(env = process.env) {
  const c = String(env.DSH_CHECKIN_ALL_EPIC_COUNTRY || '').trim().toUpperCase()
  return /^[A-Z]{2}$/.test(c) ? c : ''
}

/** 地区：决定价格币种和能不能领（有的游戏锁区）。默认国区 */
export function epicCountry(env = process.env) {
  return epicCountryOverride(env) || 'CN'
}

/** country 传 '' = 全球列表（不按地区过滤） */
export function promoUrl(country = 'CN', locale = 'zh-CN') {
  const qs = new URLSearchParams(country ? { locale, country, allowCountries: country } : { locale })
  return `${PROMO_ORIGIN}/freeGamesPromotions?${qs}`
}

/** 「国区」「美区」…；不认识的就写代码 */
export function regionName(country) {
  const names = { CN: '国区', US: '美区', HK: '港区', TW: '台区', JP: '日区', KR: '韩区', GB: '英区', TR: '土区', AR: '阿区', RU: '俄区', SG: '新加坡区', DE: '德区', FR: '法区' }
  return names[country] || `${country} 区`
}

/**
 * 全球列表 + 几个地区的列表 → 一份。
 * countries：你的账号涉及的地区（第一个是「主」地区，价格按它显示）；regional：country → 列表（拉失败是 null）。
 * 每款挂上 availableIn = 哪些地区的列表里有（拉失败的地区当作有，宁可不标锁区）；
 * 一个地区都没有的标 regionLocked（你的账号都可能领不了）。
 */
export function mergeRegions(global, regional, countries) {
  const pick = (key) => {
    const byId = new Map()
    const add = (x) => { if (!byId.has(x.offerId)) byId.set(x.offerId, x) }
    // 优先用主地区的版本（本地币种），其次别的地区，最后全球
    for (const c of countries) for (const x of (regional.get(c) || { [key]: [] })[key]) add(x)
    for (const x of global[key]) add(x)
    return [...byId.values()].map((x) => {
      const availableIn = countries.filter((c) => {
        const list = regional.get(c)
        return !list || list.current.some(y => y.offerId === x.offerId) || list.upcoming.some(y => y.offerId === x.offerId)
      })
      if (availableIn.length) return { ...x, availableIn }
      return { ...x, availableIn, regionLocked: countries[0], regionLockedName: countries.map(regionName).join('、') }
    })
  }
  return {
    current: pick('current').sort((a, b) => Date.parse(a.endDate) - Date.parse(b.endDate) || a.title.localeCompare(b.title)),
    upcoming: pick('upcoming').sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate) || a.title.localeCompare(b.title)),
  }
}

/** 只有一个地区时的简写 */
export function mergeRegion(global, home, country) {
  return mergeRegions(global, new Map([[country, home]]), [country])
}

/** Epic 假日活动的「神秘游戏」：揭晓前名字叫 Mystery Game 2 - Holiday Sale 2026 */
export function mysteryInfo(title) {
  const m = /mystery game\s*(\d+)?/i.exec(String(title || ''))
  if (!m) return null
  return { no: m[1] ? Number(m[1]) : 0, holiday: /holiday/i.test(title) }
}

/** 结账页：登录着的浏览器打开就是 0 元下单页 */
export function claimUrl(namespace, offerId) {
  return `${STORE_ORIGIN}/purchase?offers=1-${encodeURIComponent(namespace)}-${encodeURIComponent(offerId)}`
}

/** Epic 商店在 Epic 账号系统里的 client_id（商店登录页 www.epicgames.com/id/login 带的那个） */
const EPIC_STORE_CLIENT = '875a3b57d3a640a6b7f9b4e883463ab4'

/**
 * Epic 登录页：登录完跳回 redirectUrl。
 * 参数照抄国区商店自己生成的登录链接（lang=zh-CN&noHostRedirect=true&redirectUrl=…&client_id=…）：
 * 不带这些的话，登录页会把 redirectUrl 变成不带 /zh-CN/ 的 /p/…，登完落进外区商店，国区号领不了。
 */
export function epicLoginUrl(redirectUrl) {
  const qs = new URLSearchParams({
    lang: 'zh-CN',
    noHostRedirect: 'true',
    redirectUrl,
    client_id: EPIC_STORE_CLIENT,
  })
  return `https://www.epicgames.com/id/login?${qs}`
}

/** 商店页的 slug：offerMappings > catalogNs.mappings > productSlug > urlSlug（urlSlug 常常是一串 hex id，不能用） */
export function pageSlug(el) {
  const clean = (s) => {
    const v = String(s || '').trim().replace(/^\/+|\/+$/g, '')
    // 神秘游戏未揭晓时 Epic 给的是 "[]" 这类占位 slug，拼出来是 /p/[] 打不开，退回免费游戏页
    if (!v || /[\[\]]/.test(v)) return ''
    return v
  }
  const pick = (list) => {
    if (!Array.isArray(list)) return ''
    const hits = list.filter(m => m && m.pageSlug)
    const hit = hits.find(m => m.pageType === 'productHome') || hits[0]
    return hit ? clean(hit.pageSlug) : ''
  }
  const fromOffer = pick(el.offerMappings)
  if (fromOffer) return fromOffer
  const fromNs = pick(el.catalogNs && el.catalogNs.mappings)
  if (fromNs) return fromNs
  if (el.productSlug) {
    const v = clean(String(el.productSlug).replace(/\/home$/, ''))
    if (v) return v
  }
  if (el.urlSlug && !/^[0-9a-f]{32}$/i.test(el.urlSlug)) return clean(el.urlSlug)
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
      mystery: mysteryInfo(el.title),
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
    groups.get(key).games.push({
      offerId, title: String(rec.title || ''), claimed: Boolean(rec.claimed), pageUrl: String(rec.pageUrl || ''),
      accounts: Array.isArray(rec.accounts) ? rec.accounts : [],
    })
  }
  return [...groups.values()]
    .sort((a, b) => (a.week < b.week ? 1 : a.week > b.week ? -1 : 0))
    .slice(0, limit)
    .map((w) => {
      // 每个号这周领了几款 / 能领几款（领不了的那款不算进它的总数）
      const tally = new Map()
      for (const g of w.games) {
        for (const a of g.accounts) {
          const t = tally.get(a.name) || { name: a.name, got: 0, total: 0 }
          t.total += 1
          if (a.owned) t.got += 1
          tally.set(a.name, t)
        }
      }
      return {
        ...w,
        games: w.games.sort((a, b) => a.title.localeCompare(b.title)),
        claimed: w.games.filter(g => g.claimed).length,
        accounts: tally.size > 1 ? [...tally.values()] : [],
      }
    })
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

export function createEpicProvider({
  log = () => {}, env = process.env, fetchImpl = (...a) => fetch(...a), now = () => Date.now(),
  openWindow = openCleanWindow, openAccount = openAccountWindow,
} = {}) {
  /** country（'' = 全球）→ { at, data } */
  const cache = new Map()
  /** accountId → { at, owned:Set, displayName } */
  const ownedCache = new Map()
  /** 正在进行的设备码登录 */
  let pending = null

  const fetchPromos = async ({ force = false, country = '' } = {}) => {
    const hit = cache.get(country)
    if (!force && hit && now() - hit.at < CACHE_MS) return hit.data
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
    cache.set(country, { at: now(), data })
    return data
  }

  /**
   * 每个账号算哪个区：环境变量（强制）> 账号注册的国家 > 第一个读得到的账号的国家 > 国区。
   * 返回 { countryOf(account), countries（去重，主地区在前） }
   */
  const regionsOf = (checked) => {
    const forced = epicCountryOverride(env)
    const fallback = forced || (checked.find(c => c.ok && c.country) || {}).country || 'CN'
    const countryOf = c => forced || (c && c.country) || fallback
    const countries = [...new Set([fallback, ...checked.filter(c => c.ok).map(countryOf)])]
    return { countryOf, countries }
  }

  /** 逐个账号查游戏库（同一家接口，别并发） */
  const checkAccounts = async (accounts, { force = false } = {}) => {
    const out = []
    for (const a of accounts) {
      const hit = ownedCache.get(a.accountId)
      if (!force && hit && now() - hit.at < OWNED_CACHE_MS) {
        out.push({ ...a, ok: true, owned: hit.owned, country: hit.country })
        continue
      }
      try {
        // 名字用本机存的（登录时记下的 Epic 昵称，或你改过的备注），不被每次查库覆盖
        const { owned, country = '' } = await ownedItemsOf(a, { fetchImpl })
        ownedCache.set(a.accountId, { at: now(), owned, country })
        out.push({ ...a, ok: true, owned, country })
      } catch (error) {
        ownedCache.delete(a.accountId)
        log(`dsh-checkin-all: [Epic] ${a.name} 读游戏库失败 ${error.message}`, 'warn')
        out.push({ ...a, ok: false, code: error.code || 'error', error: error.message })
      }
    }
    return out
  }

  /** 给每款游戏挂上「领没领」：游戏库里有（所有登录的账号都有）或者手动标过，都算领了 */
  const decorate = (games, doc, checked, countryOf = () => '') => {
    const good = checked.filter(c => c.ok)
    return games.map((g) => {
      // 只看这款在其地区能领的账号；锁区的账号单独列出来
      const can = c => !Array.isArray(g.availableIn) || g.availableIn.includes(countryOf(c))
      const eligible = good.filter(can)
      const lockedFor = good.filter(c => !can(c)).map(c => `${c.name}（${regionName(countryOf(c))}）`)
      const ownedBy = eligible.filter(c => ownsGame(c.owned, g)).map(c => c.name)
      const missingFor = eligible.filter(c => !ownsGame(c.owned, g)).map(c => c.name)
      const inLibrary = eligible.length > 0 && good.length === checked.length && missingFor.length === 0
      // 每个号一行：已入库 / 待领取 / 领不了（这个号的地区没有这款）
      const perAccount = good.map(c => ({
        accountId: c.accountId,
        name: c.name,
        region: regionName(countryOf(c)),
        state: !can(c) ? 'locked' : ownsGame(c.owned, g) ? 'owned' : 'missing',
      }))
      const manual = Boolean(doc.claimed[g.offerId])
      return {
        ...g,
        claimed: inLibrary || manual,
        inLibrary,
        manual,
        ownedBy,
        missingFor,
        lockedFor,
        perAccount,
        multi: good.length > 1,
        claimedAt: manual ? doc.claimed[g.offerId].at : '',
        endText: formatBeijing(g.endDate),
        startText: formatBeijing(g.startDate),
      }
    })
  }

  /** 能领的（锁区的不算：领不了的不催、不算「待领取」） */
  const claimable = (current) => current.filter(g => !g.regionLocked)
  const bookTitle = g => `《${g.title.replace(/^《|》$/g, '')}》`

  const describe = (current) => {
    const mine = claimable(current)
    const locked = current.filter(g => g.regionLocked)
    const lockedText = locked.length
      ? `${locked.map(bookTitle).join('、')} ${regionName(locked[0].regionLocked)}商店没有，可能领不了`
      : ''
    if (!mine.length) return lockedText || '这会儿没有免费游戏'
    const left = mine.filter(g => !g.claimed)
    // 几个号的时候写明是哪个号还没领：《X》（欧区号）
    const who = g => (g.multi && g.missingFor && g.missingFor.length ? `（${g.missingFor.join('、')}）` : '')
    const main = !left.length ? `本周 ${mine.length} 款都领了` : `还有 ${left.length} 款没领：${left.map(g => bookTitle(g) + who(g)).join('、')}`
    return lockedText ? `${main}；${lockedText}` : main
  }

  /** 登录有问题的账号，拼成一句提示 */
  const accountTrouble = (checked) => checked
    .filter(c => !c.ok)
    .map(c => (c.code === 'EPIC_AUTH_INVALID' ? `${c.name} 的登录失效了，重新点「登录」`
      : c.code === 'EPIC_BLOCKED' ? `${c.name} 查不了游戏库：Epic 拦了这台机器的 IP（VPS 常见），领完手动点「我领好了」`
        : `${c.name} 查游戏库失败（${String(c.error || '').slice(0, 60)}）`))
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
        detail: `${accounts.map((a) => {
          const c = epicCountryOverride(env) || (ownedCache.get(a.accountId) || {}).country
          return c ? `${a.name}（${regionName(c)}）` : a.name
        }).join('、')}，长期有效，自动查游戏库`,
      }
    },

    async needsLogin() {
      return false
    },

    async games({ force = false } = {}) {
      const global = await fetchPromos({ force, country: '' })
      const doc = await readState(env)
      const accounts = await loadAccounts(env)
      await pruneProfiles(accounts, env, now())
      // 本周没有免费游戏就不必查库；有才查（顺便知道账号是哪个地区的）
      const checked = global.current.length || global.upcoming.length ? await checkAccounts(accounts, { force }) : []
      const { countryOf, countries } = regionsOf(checked)
      const country = countries[0]
      // 每个地区拉一份；拉不到的当作「都有」（不标锁区），别因为这个整个出错
      const regional = new Map()
      for (const c of countries) {
        regional.set(c, await fetchPromos({ force, country: c }).catch((error) => {
          log(`dsh-checkin-all: [Epic] ${regionName(c)}促销列表读取失败 ${error.message}`, 'warn')
          return null
        }))
      }
      const data = mergeRegions(global, regional, countries)
      const current = decorate(data.current, doc, checked, countryOf)
      // 记一笔「这周送了啥、领没领」：有变化才写文件，别每次开面板都写（锁区领不了的不记）
      const accountsOf = g => (g.perAccount || []).filter(p => p.state !== 'locked').map(p => ({ name: p.name, owned: p.state === 'owned' }))
      const changed = claimable(current).filter((g) => {
        const h = doc.history[g.offerId]
        return !h || Boolean(h.claimed) !== g.claimed || h.endDate !== g.endDate || h.title !== g.title
          || JSON.stringify(h.accounts || []) !== JSON.stringify(accountsOf(g))
      })
      let history = doc.history
      if (changed.length) {
        history = await editState(env, (d) => {
          for (const g of changed) {
            d.history[g.offerId] = { title: g.title, startDate: g.startDate, endDate: g.endDate, claimed: g.claimed, pageUrl: g.pageUrl, accounts: accountsOf(g) }
          }
          return d.history
        }, now())
      }
      return {
        history: weeklyHistory(history),
        current,
        upcoming: decorate(data.upcoming, doc, checked, countryOf),
        country,
        countries,
        regionName: regionName(country),
        accounts: checked.map(c => ({ name: c.name, ok: c.ok, region: regionName(countryOf(c)), ...(c.ok ? {} : { code: c.code, error: c.error }) })),
        trouble: accountTrouble(checked),
      }
    },

    async panel({ force = false } = {}) {
      const { current, upcoming, country, regionName: region, accounts, trouble, history } = await this.games({ force })
      const day = beijingDayKey(new Date(now()))
      const mine = claimable(current)
      const done = mine.length > 0 && mine.every(g => g.claimed)
      const status = !mine.length ? 4 : done ? 3 : 2
      const today = {
        dayNo: 1, date: day, points: mine.length, bonusPoints: 0, status, isToday: true,
        tag: !mine.length ? (current.length ? `${region}没有` : '本周没有') : done ? '本周已领' : '待领取',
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
        // 卡片上已经写了的（这会儿没有 / 锁区）下面不再重复；只说能领的那几款，账号有问题照样提示
        noteText: mine.length ? describe(mine) + (trouble ? `（${trouble}）` : '') : trouble,
        epic: { current, upcoming, country, regionName: region, accounts, linked: accounts.length > 0, history },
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
      const mine = claimable(current)
      if (!mine.length) {
        return { ...base, ok: true, outcome: OUTCOME.NO_TASK, message, elapsedMs: now() - startedAt }
      }
      const left = mine.filter(g => !g.claimed)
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
     * 用某个号的专用窗口打开这款的游戏页（窗口里没登录就先开登录页，登完跳回游戏页）。
     * 只认本周（或下周）列表里真有的游戏、插件里真有的号；地址由插件自己拼，不接受面板传来的网址。
     */
    async openClaim(offerId, accountId) {
      const id = String(offerId || '')
      const account = (await loadAccounts(env)).find(a => a.accountId === String(accountId || ''))
      if (!account) throw new EpicError('EPIC_UNKNOWN_ACCOUNT', '插件里没有这个 Epic 号了，刷新一下')
      const lists = [await fetchPromos({ country: '' }), ...[...cache.values()].map(c => c.data)]
      const game = lists.flatMap(l => [...l.current, ...l.upcoming]).find(g => g.offerId === id)
      if (!game) throw new EpicError('EPIC_UNKNOWN_GAME', '这款不在本周的免费列表里（可能已经换周了），刷新一下再试')
      // 打开游戏商店页而不是直接开 /purchase?offers=… 结账页：结账页在没有完整商店登录态的
      // 专用窗口里会直接回 400（实测国区号、美区号都中招）；商店页是公开页，登录着就能点
      // 「获取」→「下订单」，没登录也会引导登录，稳得多。
      const pageUrl = game.pageUrl || game.claimUrl
      const { firstTime, needLogin, url } = await openAccount(account.accountId, pageUrl, { env, firstTimeUrl: epicLoginUrl(pageUrl) })
      ownedCache.delete(account.accountId)
      return { ok: true, account: account.name, firstTime, needLogin, url, claimUrl: game.claimUrl }
    },

    /**
     * 标记「我领好了 / 撤销」。
     * 只接受这周（或下周）列表里真有的游戏，免得记一堆查不到的 id。
     */
    async mark(offerId, claimed = true) {
      const id = String(offerId || '')
      // 全球列表 + 所有已缓存的地区列表里找（锁区的游戏也能手动标）
      const lists = [await fetchPromos({ country: '' }), ...[...cache.values()].map(c => c.data)]
      const game = lists.flatMap(l => [...l.current, ...l.upcoming]).find(g => g.offerId === id)
      if (!game) throw new EpicError('EPIC_UNKNOWN_GAME', '这款不在本周的免费列表里（可能已经换周了），刷新一下再试')
      await editState(env, (doc) => {
        if (claimed) doc.claimed[id] = { title: game.title, at: new Date(now()).toISOString(), endDate: game.endDate }
        else delete doc.claimed[id]
      }, now())
      return { ok: true, offerId: id, claimed: Boolean(claimed), title: game.title }
    },

    // ── 设备码登录：点「登录」→ 网页上确认 → 存 deviceAuth（长期有效） ──

    /** clean：加第二个号，用不带旧登录的干净窗口打开确认页 */
    async loginStart({ clean = false } = {}) {
      if (pending) {
        pending.abort = true
        if (pending.window) void pending.window.close()
      }
      const device = await startDeviceLogin({ fetchImpl })
      const state = { device, abort: false, done: null, error: null, window: null }
      const closeWindow = () => { if (state.window) void state.window.close() }
      const signal = { get aborted() { return state.abort } }
      // 后台轮询：面板每 3 秒来问一次结果，不用一直挂着请求
      state.promise = (async () => {
        const loginToken = await pollDeviceLogin(device, { fetchImpl, signal })
        const auth = await createDeviceAuth(loginToken, { fetchImpl })
        if (state.abort) throw new EpicAuthError('EPIC_LOGIN_ABORTED', '登录已取消')
        // 干净窗口里这会儿 Epic 网页也登录着这个号：留下来当它的专用窗口（「用这个号领」用）
        if (state.window) {
          const w = state.window
          state.window = null
          await w.keepFor(auth.accountId).catch(() => {})
        }
        const name = auth.displayName || `Epic ${auth.accountId.slice(0, 6)}`
        // 同一个 Epic 账号再登一次 = 更新那条，不重复加；告诉面板「这个号早就在了」，
        // 不然用户以为加了个新号（网页上会直接用浏览器里已登录的那个号确认）
        let existing = false
        await editAccounts('epic', (list) => {
          const entry = { accountId: auth.accountId, deviceId: auth.deviceId, secret: auth.secret, client: auth.client, name, savedAt: new Date(now()).toISOString() }
          const same = list.findIndex(a => a && a.accountId === auth.accountId)
          existing = same >= 0
          if (existing) list[same] = { ...list[same], ...entry }
          else list.push(entry)
        }, env)
        ownedCache.delete(auth.accountId)
        log(`dsh-checkin-all: [Epic] ${name} ${existing ? '重新登录（同一个账号，已更新）' : '登录成功，已保存长期登录'}`)
        return { ok: true, account: name, existing }
      })().then(
        (r) => { state.done = r; closeWindow() },
        (error) => {
          state.error = error
          closeWindow()
          if (error && error.code !== 'EPIC_LOGIN_ABORTED') {
            log(`dsh-checkin-all: [Epic] 登录失败 ${error.code || ''} ${error.epicCode || ''} ${error.message}`, 'warn')
          }
        },
      )
      pending = state
      // 开不了干净窗口（没装 Chrome、在服务器上）不算失败：面板照样给链接，提示用无痕窗口
      let windowError = ''
      if (clean) {
        try {
          state.window = await openWindow(device.verificationUriComplete, { env })
        } catch (error) {
          windowError = error.message
        }
      }
      return {
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        verificationUriComplete: device.verificationUriComplete,
        expiresInSec: device.expiresInSec,
        cleanWindow: Boolean(state.window),
        ...(windowError ? { windowError } : {}),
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
        if (pending.window) void pending.window.close()
        pending = null
      }
    },
  }
}

function sleep(ms) {
  return new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })
}
