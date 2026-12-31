// Tripo App 每日签到。Studio 的登录 Cookie 只发给同区认证服务，App 网关只接收短期 JWT。
import { randomBytes } from 'node:crypto'
import { editAccounts, listAccounts } from '../checkin-secrets.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'
import { DAY_STATUS, OUTCOME, mergeAccountResults } from './base.js'

const SITES = {
  cn: { studio: 'https://studio.tripo3d.com', auth: 'https://auth-cn.tripo3d.com', api: 'https://msapi.tripo3d.com' },
  global: { studio: 'https://studio.tripo3d.ai', auth: 'https://auth.tripo3d.ai', api: 'https://msapi.tripo3d.ai' },
}
const LOGIN_HINT = '在「配置凭据」选择 Tripo Studio 站点，填写 ory_kratos_session 的值'
const loginError = message => Object.assign(new Error(message), { code: OUTCOME.NEEDS_LOGIN })

function credentials({ region, session } = {}) {
  if (region !== 'cn' && region !== 'global') throw loginError('请选择登录的 Tripo Studio 站点（cn 或 global）')
  const value = typeof session === 'string' ? session.trim().replace(/^ory_kratos_session=/, '') : ''
  if (!/^[A-Za-z0-9._~%+\/-]+=*$/.test(value) || value.startsWith('tsk_')) {
    throw loginError('请只粘贴 ory_kratos_session 的值，不能使用整段 Cookie 或开发者 API Key')
  }
  return { region, session: value }
}

// 同一会话重复粘贴不增加账号。更新指定账号时保留原 id，避免影响其他账号的记账。
export function saveTripoAccount(entry, env = process.env) {
  const { region, session } = credentials(entry)
  return editAccounts('tripo', list => {
    const same = list.find(a => a.region === region && a.session === session)
    const old = entry.id ? list.find(a => a.id === entry.id) : same
    if (entry.id && !old) throw new Error('找不到要更新的 Tripo AI 账号，请刷新列表')
    if (same && old !== same) throw new Error('这份凭据已经配置在另一个 Tripo AI 账号上')
    const id = old?.id || randomBytes(5).toString('hex')
    const name = String(entry.name || '').trim().slice(0, 24) || old?.name || ''
    const record = { id, name, region, session, savedAt: new Date().toISOString() }
    if (old) list[list.indexOf(old)] = record
    else list.push(record)
    return { id }
  }, env)
}

// 成功回包也带 error.code = 0。不能只看 HTTP 状态或 error 对象是否存在。
function checkReply(body, status) {
  const zero = code => code === 0 || code === '0'
  const codes = [body?.error?.code, body?.code].filter(code => code != null && !zero(code))
  if (status === 401 || status === 403 || codes.some(c => [401, 403, 16, 1002, '401', '403', '16', '1002', 'AUTH_SESSION_EXPIRED'].includes(c))) {
    throw loginError(`Tripo AI 登录过期或站点不匹配，请重新登录并${LOGIN_HINT}`)
  }
  if (status < 200 || status >= 300 || !body || typeof body !== 'object' || body.ok === false ||
      (body.error && !zero(body.error.code)) || codes.length) {
    throw new Error(`Tripo AI 请求失败（HTTP ${status}）`)
  }
  return body
}

async function post(url, headers, body) {
  let response, json
  try {
    response = await fetch(url, {
      method: 'POST', headers: { accept: 'application/json', ...headers }, body,
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
    json = await response.json().catch(() => null)
  } catch {
    // 不把包含 Cookie、请求头或响应正文的异常透传给日志和面板。
    throw new Error('Tripo AI 请求超时或网络异常')
  }
  return checkReply(json, response.status)
}

async function openSession(account) {
  const { region, session } = credentials(account)
  const site = SITES[region]
  const login = await post(`${site.auth}/identity/session/refresh`, {
    origin: site.studio, cookie: `ory_kratos_session=${session}`,
    'X-Client-ID': 'studio-web', 'X-Platform': 'web', 'X-Business': 'tripo',
    'X-App-Version': 'dev', 'X-SDK-Version': 'auth-web/4.1.12',
  })
  const jwt = login.data?.jwt
  if (login.ok !== true || typeof jwt !== 'string' || !jwt.trim()) throw loginError(`Studio 未返回登录令牌，请${LOGIN_HINT}`)
  return async method => {
    const reply = await post(`${site.api}/ms/app/api`, {
      'Content-Type': 'application/json', 'X-Auth-Token': jwt, 'X-App-Name': 'tripo',
      'X-Time-Zone': CHECKIN_TZ, 'X-Micro-Method': `/tripo.app.api.bff.CheckinService/${method}`,
    }, '{}')
    return reply.data == null ? reply : checkReply(reply.data, 200)
  }
}

async function checkedToday(call) {
  const { status } = await call('GetCheckinStatus')
  // Protobuf JSON 允许省略默认值 false。没有合法状态对象则停止，不发送领取请求。
  if (!status || typeof status !== 'object' || Array.isArray(status) ||
      (status.checkedToday !== undefined && typeof status.checkedToday !== 'boolean')) {
    throw new Error('Tripo AI 未返回有效签到状态')
  }
  return status.checkedToday === true
}

function dailyPanel(done, { points = null, limited = false, label = '' } = {}) {
  const tag = limited ? '达上限' : done ? '已签到' : '未签到'
  const status = limited ? DAY_STATUS.disabled : done ? DAY_STATUS.claimed : DAY_STATUS.claimable
  const today = { dayNo: 1, isToday: true, status, points, bonusPoints: 0, tag }
  const note = limited ? '本月签到奖励已达上限' : done
    ? `今天已签到${points ? `，获得 ${points} 积分` : ''}`
    : '今天还没签到，奖励以 Tripo App 实际回执为准'
  return {
    style: 'daily', title: 'Tripo App 每日签到', today, days: [today], claimable: !done && !limited,
    claimedDays: done ? 1 : 0, totalPoints: points ?? 0, noteText: label ? `${label} · ${note}` : note,
  }
}

async function runOne(account, { trigger = 'manual', dryRun = false, label = '' } = {}) {
  const day = beijingDayKey()
  const result = (outcome, message, points = null, panel = null) => ({
    provider: 'tripo', day, timeZone: CHECKIN_TZ, trigger, outcome, points: points ?? 0,
    ok: outcome !== OUTCOME.FAILED && outcome !== OUTCOME.NEEDS_LOGIN,
    message: label ? `${label}：${message}` : message, ...(panel ? { panel } : {}),
  })
  try {
    const call = await openSession(account)
    const done = await checkedToday(call)
    if (dryRun) return result(OUTCOME.DRY, done ? '今天已签到（只查询）' : '今天未签到（只查询）', null, dailyPanel(done, { label }))
    const already = () => result(OUTCOME.ALREADY, '今天已签到', null, dailyPanel(true, { label }))
    if (done) return already()
    const claim = await call('Checkin')
    if (claim.result === 'CHECKIN_RESULT_ALREADY_CHECKED') return already()
    if (claim.result === 'CHECKIN_RESULT_MONTH_LIMIT_REACHED') {
      return result(OUTCOME.NO_TASK, '本月签到奖励已达上限', null, dailyPanel(false, { label, limited: true }))
    }
    if (claim.result !== 'CHECKIN_RESULT_GRANTED' || (claim.status !== undefined && claim.status?.checkedToday !== true)) {
      return result(OUTCOME.FAILED, 'Tripo AI 未确认发放签到奖励')
    }
    const amount = claim.rewardCredits
    const n = typeof amount === 'string' || typeof amount === 'number' ? Number(amount) : 0
    const points = Number.isFinite(n) && n > 0 ? n : null
    return result(OUTCOME.CLAIMED, points ? `签到成功 +${points} 积分` : '签到成功，回执未提供积分数', points, dailyPanel(true, { points, label }))
  } catch (error) {
    return result(error.code === OUTCOME.NEEDS_LOGIN ? OUTCOME.NEEDS_LOGIN : OUTCOME.FAILED, error.message)
  }
}

export function createTripoProvider({ env = process.env } = {}) {
  const accounts = () => listAccounts('tripo', env)
  const labelOf = a => a.name || `#${a.id}`
  const account = async () => {
    const list = await accounts()
    if (!list.length) return { loggedIn: false, label: '未配置', detail: LOGIN_HINT }
    return { loggedIn: true, label: `已配置 ${list.length} 个账号`, detail: 'Tripo App 与 Studio 共用积分' }
  }
  return {
    id: 'tripo', name: 'Tripo AI', short: 'Tripo', color: '#151515', unit: '积分',
    timeZoneMode: 'fixed', timeZone: CHECKIN_TZ,
    account, needsLogin: async () => !(await account()).loggedIn,
    async panel() {
      const list = await accounts()
      if (!list.length) throw loginError(LOGIN_HINT)
      const done = await checkedToday(await openSession(list[0]))
      return dailyPanel(done, { label: list.length > 1 ? labelOf(list[0]) : '' })
    },
    runOne,
    async run({ trigger = 'manual', dryRun = false } = {}) {
      const list = await accounts()
      if (!list.length) return { provider: 'tripo', trigger, ok: false, outcome: OUTCOME.NEEDS_LOGIN, points: 0, perAccount: [], message: LOGIN_HINT }
      const items = []
      for (const a of list) {
        const label = labelOf(a)
        const result = await runOne(a, { trigger, dryRun, label: list.length > 1 ? label : '' })
        items.push({ ok: true, key: `m:${a.id}`, label, result })
      }
      const merged = mergeAccountResults('tripo', items, { trigger, dryRun, unit: '积分', tz: CHECKIN_TZ })
      if (items.length === 1) return { ...items[0].result, perAccount: merged.perAccount, accounts: 1 }
      if (items.every(it => it.result.outcome === OUTCOME.NEEDS_LOGIN)) {
        merged.ok = false
        merged.outcome = OUTCOME.NEEDS_LOGIN
      } else if (dryRun && items.some(it => !it.result.ok)) merged.ok = false
      return merged
    },
  }
}
