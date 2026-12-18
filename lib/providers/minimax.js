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

/**
 * 账本里「某一天入账了几笔签到积分」。
 * credit_type 2 = 每日签到发放；1 是别的赠额（比如充值），不算签到。
 *
 * 导出出来是为了能单测：判「今天到底签没签上」只能看这个数，不能看接口怎么说。
 */
export function countCreditedToday(entries, dayKey = beijingDayKey()) {
  return (entries || []).filter((e) => e.creditType === 2 && e.granted > 0 && e.grantedAtMs
    && beijingDayKey(new Date(e.grantedAtMs)) === dayKey).length
}

export function createMinimaxProvider({ log = () => {} } = {}) {
  let pending = null

  /** 统一北京时间：服务端按 timezone_id 算「今天」，传本机时区会在美西晚上错一天 */
  const timeZoneOf = () => CHECKIN_TZ

  /**
   * 服务端账本里「今天已经入账了几笔」。
   * claim 返回成功不代表真入账——网关会降级成合成响应。用账本当唯一判据。
   * 读不到账本就返回 null（不知道），别猜。
   */
  async function creditedTodayCount(ns, token) {
    try {
      const c = await fetchCredits({ buildEnv: ns.buildEnv, region: ns.region, token })
      return countCreditedToday(c.entries)
    } catch {
      return null
    }
  }

  /** 等账本里多出一笔（服务端入账可能有几秒延迟，最多等 ~8 秒） */
  async function waitForCredit(ns, token, before, attempts = 5) {
    if (before === null) return null
    for (let i = 0; i < attempts; i += 1) {
      const after = await creditedTodayCount(ns, token)
      if (after === null) return null
      if (after > before) return true
      await new Promise((r) => setTimeout(r, 1500))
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
        const grantedBefore = await creditedTodayCount(ns, token)
        log(`dsh-checkin-all: [MiniMax] ${describePanel(panel)}`)

        if (dryRun) {
          return {
            ok: true, outcome: OUTCOME.DRY, provider: 'minimax', trigger, timeZone,
            panel, day: beijingDayKey(), elapsedMs: Date.now() - startedAt,
            message: describePanel(panel),
          }
        }

        if (!panel.claimable && panel.today && panel.today.status === 3) {
          // 面板说今天已领——但账本里今天可能根本没有这一笔（网关降级过的假成功）。
          // 账本读得到却没有今天的入账，就别当成已签到。
          if (grantedBefore === 0) {
            const result = {
              ok: false, outcome: OUTCOME.FAILED, provider: 'minimax', trigger, timeZone,
              points: 0, dayNo: panel.today.dayNo, day: beijingDayKey(),
              consecutiveDays: panel.today.dayNo,
              panel, elapsedMs: Date.now() - startedAt,
              message: '面板显示今天已签到，但服务端账本里没有这一笔入账（之前被网关当成脚本请求降级过），今天领不到了',
            }
            log(`dsh-checkin-all: [MiniMax] ${result.message}`, 'warn')
            return result
          }
          return {
            ok: true, outcome: OUTCOME.ALREADY, provider: 'minimax', trigger, timeZone,
            points: 0, dayNo: panel.today.dayNo, day: beijingDayKey(),
            // day_no 就是服务端的「第几天」，也就是连续签到天数
            consecutiveDays: panel.today.dayNo,
            panel, message: describePanel(panel), elapsedMs: Date.now() - startedAt,
          }
        }

        const claimed = await claim({ buildEnv: ns.buildEnv, region: ns.region, token, timeZone })
        // 网关偶尔会对「不像真客户端」的请求回一个 HTTP 200 的合成成功响应：
        // claim_result=2，但积分没进账本。用服务端账本复核，别把假成功记成已签到。
        const grantedAfter = await waitForCredit(ns, token, grantedBefore)
        const credited = grantedBefore === null || grantedAfter === null ? null : grantedAfter
        // credited === null：账本读不到，只能信接口；credited === false：接口说领了但账本没动 = 假成功
        const reallyClaimed = credited === null
          ? claimed.claimed
          : credited
        const reallyAlready = credited === null
          ? claimed.alreadyClaimed
          : !credited && !claimed.claimed && grantedBefore > 0
        const result = {
          ok: reallyClaimed || reallyAlready,
          outcome: reallyClaimed ? OUTCOME.CLAIMED : reallyAlready ? OUTCOME.ALREADY : OUTCOME.FAILED,
          provider: 'minimax',
          trigger,
          timeZone,
          points: reallyClaimed ? claimed.points : 0,
          dayNo: claimed.dayNo,
          consecutiveDays: claimed.dayNo,
          day: beijingDayKey(),
          panel: claimed.panel || panel,
          claimId: claimed.claimId,
          elapsedMs: Date.now() - startedAt,
          message: reallyClaimed
            ? `签到成功：第 ${claimed.dayNo} 天，+${claimed.points} 分`
            : reallyAlready
              ? `今天已经签过了（第 ${claimed.dayNo} 天）`
              : `签到接口返回了未知结果（claim_result=${claimed.claimResult}）`,
        }
        if (credited === false) {
          result.message = '签到接口说领到了，但服务端账本没有入账（可能被网关当成脚本请求降级），不会记成已签到'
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
