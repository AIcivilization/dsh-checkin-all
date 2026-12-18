// lib/providers/minimax.js — MiniMax Code 签到
//
// 接口（MiniMax Code 桌面端自己用的）：
//   GET  <matrix>/minimax-cloud/api/v1/signin/status?timezone_id=<IANA>
//   POST <matrix>/minimax-cloud/api/v1/signin/claim?timezone_id=<IANA>
// 凭据来自 ~/.minimax/auth/（见 lib/credentials.js）。日期按本机时区算。

import {
  CredentialError, activeNamespace, readCredential, saveCredential, startDeviceLogin, usableCredential,
} from '../credentials.js'
import { claim, describePanel, fetchCredits, fetchPanel, normalizePanel } from '../signin.js'
import { CHECKIN_TZ, beijingDayKey } from '../tz.js'
import { OUTCOME, isReadOnly } from './base.js'

/** 账本里 credit_type=2 是每日签到发放（1 是其它赠额，不算签到） */
export const SIGNIN_CREDIT_TYPE = 2

/** 账本里「某一天入账了几笔签到积分」（按北京时间算天） */
export function countCreditedToday(entries, dayKey = beijingDayKey()) {
  return (entries || []).filter((e) => e.creditType === SIGNIN_CREDIT_TYPE && e.granted > 0
    && e.grantedAtMs > 0 && beijingDayKey(new Date(e.grantedAtMs)) === dayKey).length
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createMinimaxProvider({ log = () => {}, creditPoll = {} } = {}) {
  let pending = null
  const pollAttempts = Number(creditPoll.attempts) > 0 ? Number(creditPoll.attempts) : 6
  const pollIntervalMs = Number.isFinite(Number(creditPoll.intervalMs)) ? Number(creditPoll.intervalMs) : 1500

  /** 统一北京时间：服务端按 timezone_id 算「今天」，传本机时区会在美西晚上错一天 */
  const timeZoneOf = () => CHECKIN_TZ

  /**
   * 服务端账本里今天已入账的签到笔数。读不到返回 null（不知道），别猜。
   * 2026-12-17 起网关按 UA 把脚本请求的 claim 降级成「合成成功响应」——
   * HTTP 200、claim_result 看起来正常，但积分不进账本，只能以账本为准。
   */
  async function creditedTodayCount(ns, token) {
    try {
      const c = await fetchCredits({ buildEnv: ns.buildEnv, region: ns.region, token })
      return countCreditedToday(c.entries)
    } catch (error) {
      log(`dsh-checkin-all: [MiniMax] 账本读不到，无法复核是否入账（${error.message}）`, 'warn')
      return null
    }
  }

  /** 领完等账本多出入账（服务端可能延迟几秒）；返回 true/false/null（读不到） */
  async function waitForCredit(ns, token, before) {
    if (before === null) return null
    if (before > 0) return true
    for (let i = 0; i < pollAttempts; i += 1) {
      if (i > 0) await sleep(pollIntervalMs)
      const after = await creditedTodayCount(ns, token)
      if (after === null) return null
      if (after > before) return true
    }
    return false
  }

  return {
    id: 'minimax',
    name: 'MiniMax Code',
    short: 'MiniMax',
    color: '#2f6bff',
    unit: '分',
    /** 签到按本机时区算 */
    timeZoneMode: 'local',

    async account() {
      const ns = await activeNamespace()
      const credential = await readCredential(ns)
      if (!credential) {
        return { loggedIn: false, label: '未登录', detail: ns.credentialPath }
      }
      const seconds = Math.round((credential.expiresAtMs - Date.now()) / 1000)
      return {
        loggedIn: true,
        label: `已登录 · ${ns.region}`,
        detail: seconds > 0 ? `${Math.round(seconds / 60)} 分钟后过期` : '已过期',
        expiresInSec: seconds,
        region: ns.region,
      }
    },

    async needsLogin() {
      const account = await this.account()
      return !account.loggedIn
    },

    /** 拿一个可用 token（快过期会自动续期并写回 App；只读模式下不刷新） */
    async token({ force = false } = {}) {
      const ns = await activeNamespace()
      const readOnly = isReadOnly()
      const { credential, refreshed, warning } = await usableCredential(ns, { force, readOnly })
      if (warning) log(`dsh-checkin-all: MiniMax 登录续期没成功，先用现有的（${warning}）`, 'warn')
      if (refreshed) log('dsh-checkin-all: MiniMax 登录状态已自动续期')
      return { ns, token: credential.accessToken, credential }
    },

    async panel() {
      const { ns, token } = await this.token()
      const timeZone = timeZoneOf()
      const { panel, timeZone: used } = await fetchPanel({
        buildEnv: ns.buildEnv, region: ns.region, token, timeZone,
      })
      // 顺手读服务端账本：账户里还剩多少分（读不到不影响签到表）
      let credits = null
      try {
        const c = await fetchCredits({ buildEnv: ns.buildEnv, region: ns.region, token })
        credits = { remaining: c.remaining, granted: c.granted, count: c.entries.length }
      } catch { /* 读不到就算了 */ }
      return {
        ...panel,
        timeZone: used,
        description: describePanel(panel),
        accountCredits: credits ? credits.remaining : undefined,
        creditEntries: credits ? credits.count : undefined,
      }
    },

    async run({ trigger = 'manual', dryRun = false } = {}) {
      const timeZone = timeZoneOf()
      const startedAt = Date.now()
      try {
        const { ns, token } = await this.token()
        const before = await fetchPanel({ buildEnv: ns.buildEnv, region: ns.region, token, timeZone })
        const panel = before.panel
        log(`dsh-checkin-all: [MiniMax] ${describePanel(panel)}`)

        if (dryRun) {
          return {
            ok: true, outcome: OUTCOME.DRY, provider: 'minimax', trigger, timeZone,
            panel, day: beijingDayKey(), elapsedMs: Date.now() - startedAt,
            message: describePanel(panel),
          }
        }

        const creditedBefore = await creditedTodayCount(ns, token)
        const dayNoOf = (claimed) => Number(claimed && claimed.dayNo) || Number(panel.today && panel.today.dayNo) || 0
        const alreadyResult = (extra = {}) => ({
          ok: true, outcome: OUTCOME.ALREADY, provider: 'minimax', trigger, timeZone,
          points: 0, dayNo: dayNoOf(), day: beijingDayKey(),
          // day_no 就是服务端的「第几天」，也就是连续签到天数
          consecutiveDays: dayNoOf(),
          panel, message: `今天已经签过了（第 ${dayNoOf()} 天）`, elapsedMs: Date.now() - startedAt,
          ...extra,
        })

        // 账本已经确认今天入账：不用再打 claim（面板偶尔滞后，仍显示可领/已领）
        if (creditedBefore > 0) {
          log('dsh-checkin-all: [MiniMax] 服务端账本已确认今天入账')
          return alreadyResult()
        }

        // 账本读不到时只能信面板；读得到却没有今天的入账，说明之前被降级过，继续尝试补领
        if (!panel.claimable && panel.today && panel.today.status === 3) {
          if (creditedBefore === null) return alreadyResult()
          log('dsh-checkin-all: [MiniMax] 面板显示今天已签到，但服务端账本里没有入账，重试领取', 'warn')
        }

        const claimed = await claim({ buildEnv: ns.buildEnv, region: ns.region, token, timeZone })
        // 网关可能回合成成功响应（claim_result=1/2 但不入账），领完以服务端账本复核
        const creditedAfter = await waitForCredit(ns, token, creditedBefore)
        const unverified = creditedAfter === null

        if (creditedAfter === false) {
          const message = claimed.claimed
            ? '签到接口说领到了，但服务端账本没有今天的入账（请求可能被网关降级），这次不算签到成功'
            : '服务端账本没有今天的签到入账（请求可能被网关降级），这次不算签到成功'
          const result = {
            ok: false, outcome: OUTCOME.FAILED, provider: 'minimax', trigger, timeZone,
            points: 0, dayNo: dayNoOf(claimed), consecutiveDays: dayNoOf(claimed),
            day: beijingDayKey(), panel: claimed.panel || panel, claimId: claimed.claimId,
            elapsedMs: Date.now() - startedAt, message,
          }
          log(`dsh-checkin-all: [MiniMax] ${message}`, 'warn')
          return result
        }

        const succeeded = creditedAfter === true || claimed.claimed
        const already = !succeeded && claimed.alreadyClaimed
        const points = creditedAfter === true
          ? (claimed.points || (panel.today ? panel.today.points + panel.today.bonusPoints : 0))
          : claimed.points
        const result = {
          ok: succeeded || already,
          outcome: succeeded ? OUTCOME.CLAIMED : already ? OUTCOME.ALREADY : 'unknown',
          provider: 'minimax',
          trigger,
          timeZone,
          points: succeeded ? points : 0,
          dayNo: dayNoOf(claimed),
          consecutiveDays: dayNoOf(claimed),
          day: beijingDayKey(),
          panel: claimed.panel || panel,
          claimId: claimed.claimId,
          elapsedMs: Date.now() - startedAt,
          message: succeeded
            ? `签到成功：第 ${dayNoOf(claimed)} 天，+${points} 分${unverified ? '（账本读不到，未能复核）' : ''}`
            : already
              ? `今天已经签过了（第 ${dayNoOf(claimed)} 天）`
              : `签到接口返回了未知结果（claim_result=${claimed.claimResult}）`,
        }
        log(`dsh-checkin-all: [MiniMax] ${result.message}`)
        return result
      } catch (error) {
        log(`dsh-checkin-all: [MiniMax] 签到失败 ${error.message}`, 'warn')
        throw error
      }
    },

    async loginStart() {
      const ns = await activeNamespace()
      const device = await startDeviceLogin(ns)
      pending = { ns, device }
      return {
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        verificationUriComplete: device.verificationUriComplete,
        expiresInSec: device.expiresInSec,
      }
    },

    async loginWait({ timeoutMs = 300_000 } = {}) {
      if (!pending) throw new CredentialError('AUTH_NO_PENDING_LOGIN', '没有正在进行的登录，先发起一次')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      try {
        const grant = await pending.device.poll({ signal: controller.signal })
        const credential = await saveCredential(pending.ns, grant)
        pending = null
        log('dsh-checkin-all: [MiniMax] 登录成功，凭据已写回 MiniMax Code')
        return { ok: true, expiresAt: new Date(credential.expiresAtMs).toISOString() }
      } finally {
        clearTimeout(timer)
      }
    },

    cancelLogin() {
      pending = null
    },

    /** 给面板/工具用的签到表归一化（复用 signin.js） */
    normalize: normalizePanel,
  }
}
