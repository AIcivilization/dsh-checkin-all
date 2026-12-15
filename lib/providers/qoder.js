// lib/providers/qoder.js — Qoder 每日签到（领取每日赠送积分）
//
// 协议照 dsh-model 的 src/checkin/qoder.ts（原自 G57651/dsh-dual-checkin，MIT），
// 与 Qoder 桌面端「用量面板」自己的领取链路一致：
//   个人访问令牌（PAT）→ POST {openApi}/api/v1/jobToken/exchange → 短期 jobToken
//   GET  {openApi}/sash/api/v1/me/campaigns                    找当天的 CLAIM_BENEFIT 活动
//   POST {openApi}/sash/api/v1/me/campaigns/{id}/claim         幂等：重复领取返回 replayed，不会多发
// PAT 存在 ~/.dsh/dsh-checkin-all/secrets.json（0600）；jobToken 只在内存里用，不落盘。
//
// 「今天」按北京时间算。一个服务一张卡片；多账号时 run() 逐个签，汇总结果。

import { execFile } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { loadQoders } from '../checkin-secrets.js'
import { DAY_STATUS, OUTCOME } from './base.js'
import { CHECKIN_TZ, beijingDayKey, providerRefreshAt } from '../tz.js'

const runExec = promisify(execFile)

/**
 * 读本机 Qoder 桌面 App 的登录（只读，不写回）。
 *
 * Qoder 把 OAuth 登录态存在 Electron safeStorage 里：
 *   国内版  <App Support>/com.qodercn.app.stable/auth.v1.dat
 *   国际版  <App Support>/com.qoder.app.stable/auth.v1.dat
 *   格式 v10/v11 + AES-128-CBC，密钥来自钥匙串
 *   （国内版「Qoder CN App Safe Storage」，国际版「Qoder App Safe Storage」）
 * 解出来 { token, refreshToken, expiresAt, user, authenticationContext }。
 * authenticationContext 里带 openapi.qoder.sh => 海外版。
 *
 * 读不到就返回 null，调用方回退到手工配置的 PAT。
 */
/**
 * Qoder 桌面 App 在本机的两种发行版：
 *   国内版  com.qodercn.app.stable   钥匙串「Qoder CN App Safe Storage」
 *   国际版  com.qoder.app.stable     钥匙串「Qoder App Safe Storage」
 * 两者 auth.v1.dat 格式一致（v10/v11 + AES-CBC），只有目录名和钥匙串条目名不同。
 * 因此按「国内版优先、国际版兜底」逐个尝试，任一命中即可。
 */
export const QODER_APP_CANDIDATES = [
  { appDir: 'com.qodercn.app.stable', keychainNames: ['Qoder CN', 'Qoder'] },
  { appDir: 'com.qoder.app.stable', keychainNames: ['Qoder'] },
]

/** Qoder 数据根目录：macOS <Home>/Library/Application Support，Windows %APPDATA% */
export function qoderAppSupportRoot(env = process.env, platform = process.platform) {
  return platform === 'darwin'
    ? join(env.HOME || homedir(), 'Library', 'Application Support')
    : join(env.APPDATA || join(env.HOME || homedir(), 'AppData', 'Roaming'))
}

/** 按优先级列出本机可能存在的 Qoder 数据目录（只列举，不判断是否存在） */
export function qoderLoginDirs(env = process.env, platform = process.platform) {
  const root = qoderAppSupportRoot(env, platform)
  return QODER_APP_CANDIDATES.map(candidate => ({
    ...candidate,
    dir: join(root, candidate.appDir),
  }))
}

export async function readLocalQoderLogin(env = process.env, platform = process.platform) {
  if (platform !== 'darwin') return null
  for (const candidate of qoderLoginDirs(env, platform)) {
    const login = await readQoderLoginFrom(candidate)
    if (login) return login
  }
  return null
}

/** 从单个候选目录解出登录态；目录不存在或解不开都返回 null，交给下一个候选 */
async function readQoderLoginFrom({ dir, keychainNames }) {
  let buf
  try {
    buf = await readFile(join(dir, 'auth.v1.dat'))
  } catch {
    return null
  }
  const tag = buf.subarray(0, 3).toString()
  if (tag !== 'v10' && tag !== 'v11') return null
  const body = buf.subarray(3)

  const passwords = await macSafeStorageKeys(keychainNames)
  if (passwords.length === 0) return null

  for (const password of passwords) {
    for (const keyLen of [16, 32]) {
      try {
        const key = pbkdf2Sync(password, 'saltysalt', 1003, keyLen, 'sha1')
        const decipher = createDecipheriv(`aes-${keyLen * 8}-cbc`, key, Buffer.alloc(16, 0x20))
        const plain = Buffer.concat([decipher.update(body), decipher.final()])
        // Chromium 的 v10 可能带 32 字节 host 前缀，从第一个 { 开始解析
        const text = plain.toString('utf8')
        const start = text.indexOf('{')
        if (start < 0) continue
        const json = JSON.parse(text.slice(start))
        if (typeof json.token !== 'string' || !json.token) continue
        const ctx = String(json.authenticationContext || '')
        return {
          token: json.token,
          refreshToken: typeof json.refreshToken === 'string' ? json.refreshToken : '',
          expiresAt: json.expiresAt || '',
          email: (json.user && json.user.email) || '',
          region: /openapi[.]qoder[.]sh/.test(ctx) ? 'intl'
            : /openapi[.]qoder[.]com[.]cn/.test(ctx) ? 'cn'
              : 'intl',
        }
      } catch {
        // 换下一个密钥长度
      }
    }
  }
  return null
}

/** macOS 钥匙串里该 App 的 safeStorage 密码，按候选名依次尝试（去重保序） */
async function macSafeStorageKeys(names) {
  const found = []
  for (const name of names) {
    for (const service of [`${name} App Safe Storage`, `${name} Safe Storage`]) {
      try {
        const out = await runExec('/usr/bin/security', ['find-generic-password', '-w', '-s', service], { timeout: 30_000 })
        const v = (out.stdout || '').trim()
        if (v && !found.includes(v)) found.push(v)
      } catch {
        // 换下一个服务名
      }
    }
  }
  return found
}

export const QODER_REGIONS = {
  cn: { label: 'Qoder（国内版）', openApi: 'https://openapi.qoder.com.cn' },
  intl: { label: 'Qoder', openApi: 'https://openapi.qoder.sh' },
}

const TIMEOUT_MS = 20_000
const QODER_TZ = CHECKIN_TZ
const DAY_MS = 86_400_000

/** 记账按北京自然日。凌晨仍在上一轮内，但今天的活动要等到 10:00。 */
export function qoderRefreshedToday(now = Date.now()) {
  return now >= providerRefreshAt('qoder', beijingDayKey(now))
}

/** 当前正在进行的那一轮，10:00 前起点仍是昨天 10:00。 */
export function currentCampaignStart(now = Date.now()) {
  const refresh = providerRefreshAt('qoder', beijingDayKey(now))
  return now < refresh ? refresh - DAY_MS : refresh
}

function notRefreshed() {
  return Object.assign(new Error('Qoder 未到轮次（每天北京时间 10:00 刷新），请稍后再试'), { code: 'QODER_NOT_REFRESHED' })
}

async function call(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const text = await res.text()
  let json = {}
  try { json = text ? JSON.parse(text) : {} } catch { /* 非 JSON */ }
  return { status: res.status, json }
}

export class QoderAuthError extends Error {}

/** PAT 换短期 token；PAT 不对就抛 QoderAuthError */
export async function exchangePat(pat, region) {
  const r = await call(`${QODER_REGIONS[region].openApi}/api/v1/jobToken/exchange`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'cosy-clienttype': '5', 'cosy-version': '1.0.1', 'user-agent': 'Qoder' },
    body: JSON.stringify({ personal_token: pat }),
  })
  const token = typeof r.json.token === 'string' ? r.json.token : ''
  if (r.status >= 400 || !token) throw new QoderAuthError(`Qoder 个人访问令牌无效或已过期（HTTP ${r.status}）`)
  return token
}

const headers = (token) => ({ accept: 'application/json', authorization: `Bearer ${token}`, 'cosy-clienttype': '10', 'user-agent': 'Qoder' })

const epoch = (v) => {
  if (typeof v === 'string' && /^(?:\d{10}|\d{13})$/.test(v)) v = Number(v)
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v >= 1e12 ? v : v * 1000
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    return Number.isNaN(t) ? undefined : t
  }
  return undefined
}

/** 先按轮次筛选，再看领取状态。换轮时列表可能短暂混有昨天的活动。 */
function selectBenefits(payload, now) {
  const list = payload?.campaigns ?? payload?.data?.campaigns
  if (!Array.isArray(list) || !qoderRefreshedToday(now)) return {}
  const refresh = currentCampaignStart(now)
  const result = {}
  for (const c of list) {
    if (c?.actionType !== 'CLAIM_BENEFIT') continue
    const start = epoch(c.startAt ?? c.beginAt)
    const end = epoch(c.endAt)
    if ((start !== undefined && start < refresh) || (end !== undefined && end <= refresh)) {
      // 只返回上一轮时让调度器稍后再查，不能当成账号没有活动。
      if (end === undefined || end > refresh - DAY_MS) result.waiting = true
      continue
    }
    if (start !== undefined && start > now) {
      if (start < refresh + DAY_MS) result.waiting = true
      continue
    }
    if (end !== undefined && end < now) continue
    result.today ??= c
    if (!c.claimStatus || c.claimStatus === 'CLAIMABLE') result.claimable ??= c
    else if (c.claimStatus === 'CLAIMED') result.claimed ??= c
  }
  return result
}

export function claimableCampaign(payload, now = Date.now(), opts = {}) {
  const result = selectBenefits(payload, now)
  return opts.includeClaimed ? result.today : result.claimable
}

/** 今天这一轮内的 CLAIM_BENEFIT，不限领取状态。 */
export function todaysBenefit(payload, now = Date.now()) {
  return selectBenefits(payload, now).today
}

const amountOf = (claim, campaign) => {
  const n = Number(claim.data?.benefit?.amount ?? claim.benefit?.amount ?? campaign.benefit?.amount)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 一个 Qoder 账号签到：signed（这次签上）/ already（今天已签）；返回送的积分
 * @param {string} [pat] 个人访问令牌；没有时用 directToken（本机 App 的 OAuth token）
 * @param {'cn'|'intl'} region
 * @param {string} [directToken] 已经拿到的短期/长期 token，跳过 exchange
 */
export async function qoderCheckin(pat, region, directToken) {
  const now = Date.now()
  if (!qoderRefreshedToday(now)) throw notRefreshed()

  const base = QODER_REGIONS[region].openApi
  const token = directToken || await exchangePat(pat, region)
  const list = await call(`${base}/sash/api/v1/me/campaigns`, { headers: headers(token) })
  if (list.status === 401 || list.status === 403) throw new QoderAuthError(`Qoder 登录无效（HTTP ${list.status}）`)
  if (list.status >= 400) throw new Error(`Qoder 活动列表 HTTP ${list.status}`)

  const { claimable: campaign, claimed, waiting, today } = selectBenefits(list.json, now)
  if (campaign) {
    // 有可领的：去领
    const claim = await call(`${base}/sash/api/v1/me/campaigns/${encodeURIComponent(String(campaign.campaignId ?? campaign.id ?? ''))}/claim`, {
      method: 'POST', headers: { ...headers(token), 'content-type': 'application/json' }, body: '{}',
    })
    if (claim.status >= 400) {
      throw new Error(`Qoder 领取失败（HTTP ${claim.status}）：${String(claim.json?.message ?? '').slice(0, 120)}`)
    }
    const body = (typeof claim.json.data === 'object' && claim.json.data !== null ? claim.json.data : claim.json)
    if (body.replayed === true) return { state: 'already' }
    if (body.status !== 'CLAIMED' && body.success !== true) {
      throw new Error(`Qoder 签到返回异常：${JSON.stringify(claim.json).slice(0, 160)}`)
    }
    const credit = amountOf(claim.json, campaign)
    return { state: 'signed', ...(credit !== undefined ? { credit } : {}) }
  }

  if (claimed) {
    return {
      state: 'already',
      credit: Number(claimed.benefit?.amount) || undefined,
      campaignStart: epoch(claimed.startAt ?? claimed.beginAt),
    }
  }
  if (waiting || today) throw notRefreshed()
  // 窗口内没有任何 CLAIM_BENEFIT：说明这个账号没有这个活动
  throw Object.assign(
    new Error('这个 Qoder 账号没有可领取的签到活动（可能还没在 Qoder 官方客户端登录过该账号以开通）'),
    { code: 'QODER_NO_CAMPAIGN' },
  )
}

export function createQoderProvider({ log = () => {}, env = process.env, platform = process.platform } = {}) {
  const configHint = platform === 'darwin'
    ? '请在本机 Qoder App 登录，或在面板「配置令牌」中添加个人访问令牌（PAT）'
    : `${platform === 'win32' ? 'Windows' : '当前系统'} 不支持自动读取 Qoder App 登录，请在面板「配置令牌」中添加个人访问令牌（PAT）`
  return {
    id: 'qoder',
    name: 'Qoder',
    short: 'Qoder',
    color: '#e05a1a',
    unit: '积分',
    timeZoneMode: 'fixed',
    timeZone: QODER_TZ,

    async account() {
      const local = await readLocalQoderLogin(env, platform)
      const qoders = await loadQoders(env)
      if (!qoders.length && local) {
        return {
          loggedIn: true,
          label: `已登录 · 本机 Qoder${local.region === 'intl' ? '（海外版）' : '（国内版）'}`,
          detail: local.email || '读自 Qoder 桌面 App 的登录',
          fromLocal: true,
          region: local.region,
        }
      }
      if (!qoders.length) {
        return { loggedIn: false, label: '未配置', detail: configHint, code: 'QODER_NOT_CONFIGURED' }
      }
      const labels = qoders.map((q) => {
        const region = q.region === 'cn' ? '国内版' : ''
        const tag = q.name || (qoders.length > 1 ? `#${q.id}` : '')
        return tag ? `Qoder（${[tag, region].filter(Boolean).join(' · ')}）` : QODER_REGIONS[q.region].label
      })
      return { loggedIn: true, label: '已配置', detail: `${qoders.length} 个令牌`, accounts: labels }
    },

    async needsLogin() {
      return !(await this.account()).loggedIn
    },

    /** 面板只显示本地可判断的开放时间，不发起领取请求。 */
    async panel() {
      const qoders = await loadQoders(env)
      const local = qoders.length ? null : await readLocalQoderLogin(env, platform)
      const accounts = qoders.length || (local ? 1 : 0)
      const now = Date.now()
      const claimable = accounts > 0 && qoderRefreshedToday(now)
      const today = {
        dayNo: 1, date: beijingDay(now), points: 0, bonusPoints: 0, isToday: true,
        status: claimable ? DAY_STATUS.claimable : DAY_STATUS.upcoming,
        tag: !accounts ? '未配置' : claimable ? '已开放' : '未到轮次',
      }
      const description = !accounts ? '未配置 Qoder 令牌'
        : claimable ? 'Qoder 每天北京时间 10:00 刷新，领取结果见签到记录' : '今天的活动将于北京时间 10:00 开始'
      return {
        style: 'daily',
        days: [today],
        today,
        claimable,
        claimedDays: 0,
        totalPoints: 0,
        accountCredits: undefined,
        accounts,
        timeZone: QODER_TZ,
        description,
        noteText: description,
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const qoders = await loadQoders(env)
      // 本机 Qoder App 的登录（OAuth token）和面板里添加的个人访问令牌一起签：
      // 以前加了令牌就不再签本机 App 那个账号，两个人的账号会互相顶掉
      const local = await readLocalQoderLogin(env, platform).catch(() => null)
      if (!qoders.length && !local) {
        throw Object.assign(new Error(configHint), { code: 'QODER_NOT_CONFIGURED' })
      }
      const day = beijingDay()
      const accounts = [
        ...(local ? [{ key: 'local', label: '本机 Qoder', token: local.token, region: local.region }] : []),
        ...qoders.map(q => ({ key: `pat:${q.id}`, label: q.name || `#${q.id}`, pat: q.pat, region: q.region })),
      ]
      if (dryRun) {
        return {
          ok: true, outcome: OUTCOME.DRY, provider: 'qoder', trigger, timeZone: QODER_TZ,
          points: 0, day, message: `${accounts.length} 个 Qoder 账号（干跑，不真签）`,
        }
      }
      let signed = 0
      let already = 0
      let notYet = 0
      let noCampaign = 0
      let points = 0
      const messages = []
      const perAccount = []
      const note = (q, ok, outcome, message, pts = 0) => {
        messages.push(`${q.label}：${message}`)
        perAccount.push({ key: q.key, label: q.label, ok, outcome, points: pts, message })
      }
      for (const q of accounts) {
        try {
          const r = await qoderCheckin(q.pat, q.region, q.token)
          if (r.state === 'signed') { signed += 1; points += r.credit ?? 0; note(q, true, OUTCOME.CLAIMED, `+${r.credit ?? '?'} 积分`, r.credit ?? 0) }
          else { already += 1; note(q, true, OUTCOME.ALREADY, '今天已签') }
        } catch (error) {
          if (error.code === 'QODER_NOT_REFRESHED') {
            // 今天这轮还没刷出来：不是失败，过一会儿再来
            notYet += 1
            note(q, false, OUTCOME.NOT_YET, error.message.slice(0, 90))
          } else if (error.code === 'QODER_NO_CAMPAIGN') {
            noCampaign += 1
            note(q, false, OUTCOME.NO_TASK, error.message.slice(0, 90))
          } else {
            note(q, false, OUTCOME.FAILED, `失败（${error.message.slice(0, 80)}）`)
          }
        }
      }
      const ok = signed + already > 0 || notYet + noCampaign === accounts.length
      const outcome = signed > 0 ? OUTCOME.CLAIMED
        : already > 0 ? OUTCOME.ALREADY
          : notYet > 0 ? OUTCOME.NOT_YET
            : noCampaign > 0 ? OUTCOME.NO_TASK
              : OUTCOME.FAILED
      const result = {
        ok,
        outcome,
        provider: 'qoder',
        trigger,
        timeZone: QODER_TZ,
        points,
        day,
        accounts: accounts.length,
        perAccount,
        message: `Qoder：${messages.join('；')}`,
      }
      log(`dsh-checkin-all: [Qoder] ${result.message}`)
      if (!ok) throw Object.assign(new Error(result.message), { code: 'QODER_ALL_FAILED', result })
      return result
    },

    async loginStart() {
      throw Object.assign(new Error(configHint), { code: 'QODER_MANUAL_CONFIG' })
    },
  }
}

/** 北京时间的 YYYY-MM-DD */
const beijingDay = beijingDayKey
