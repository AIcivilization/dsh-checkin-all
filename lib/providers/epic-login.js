// lib/providers/epic-login.js — Epic 设备码登录 + 长期保持登录 + 查游戏库
//
// Epic 没有给第三方开放「查我的游戏库」的接口，这里和开源启动器 Legendary / Heroic 一样，
// 借用 Epic 官方客户端公开流传的 client id 走 Epic 自己的账号接口：
//
//   登录（一次）：
//     1. Switch 客户端 client_credentials 拿一个匿名 token
//     2. POST /oauth/deviceAuthorization            → user_code + 激活链接（epicgames.com/activate?userCode=…）
//     3. 用户在浏览器里登录 Epic 并确认
//     4. POST /oauth/token grant_type=device_code   轮询，等确认（没确认时回 authorization_pending）
//     5. 换成能建 deviceAuth 的客户端（现在是 Android；iOS 已被 Epic 停用），POST /public/account/<id>/deviceAuth
//        → { accountId, deviceId, secret }：这就是「长期登录」，不过期，改密码或在 Epic 后台撤销才失效。
//        哪个客户端被停用了就自动换下一个，建在哪个客户端上就记下来（deviceAuth 只认建它的那个客户端）。
//
//   每次查库：
//     建 deviceAuth 的那个客户端 grant_type=device_auth → exchange code → 启动器客户端 token
//     → GET entitlement-public-service …/entitlements（分页）→ 拥有的 catalogItemId 集合
//
// 插件只保存 deviceAuth 三件套（secrets.json，0600），不碰密码。

const ACCOUNT_API = 'https://account-public-service-prod.ol.epicgames.com/account/api'
const ENTITLEMENT_API = 'https://entitlement-public-service-prod08.ol.epicgames.com/entitlement/api'
const TIMEOUT_MS = 20_000
const PAGE = 1000

/** Epic 官方客户端（公开流传，Legendary / fnbr 等开源项目都在用） */
export const EPIC_CLIENTS = {
  switch: { id: '98f7e42c2e3a4f86a74eb43fbb41ed39', secret: '0a2449a2-001a-451e-afec-3e812901c4d7' },
  android: { id: '3f69e56c7649492c8cc29f1af08a8a12', secret: 'b51ee9cb12234f50a69efa67ef53812e' },
  // 2026-12 起被 Epic 停用（client_disabled），留着只为认出老数据
  ios: { id: '3446cd72694c4a4485d81b77adbb2141', secret: '9209d4a5e25a457fb9b07489d313b41a' },
  launcher: { id: '34a02cf8f4414e29b15921876da36f9a', secret: 'daafbccc737745039dffe53d94fc76cf' },
}

/** 建 deviceAuth 依次试这几个客户端：被 Epic 停用（client_disabled）就换下一个 */
export const DEVICE_AUTH_CLIENTS = ['android', 'switch']

export class EpicAuthError extends Error {
  constructor(code, message, { epicCode = '' } = {}) {
    super(message)
    this.code = code
    this.epicCode = epicCode
  }
}

const basic = (client) => `basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`

// 不能 unref：登录时进程里可能没有别的活跃句柄
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 这些 errorCode 说明 deviceAuth 已经失效（改了密码 / 在 Epic 后台撤销了），重试没用 */
const DEAD_CREDENTIAL = /invalid_grant|invalid_account_credentials|invalid_device_auth|account_not_active|account_disabled|device_auth.*not_found/i
/** 客户端被 Epic 停用了（不是账号的问题） */
const CLIENT_DISABLED = /client_disabled/i

async function call(fetchImpl, url, { method = 'GET', headers = {}, form, what = 'Epic' } = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new EpicAuthError('EPIC_NETWORK', `连不上 Epic（${what}）：${error.message}`)
  }
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!response.ok) {
    // 403 + 一页 HTML（不是 Epic 的 JSON 报错）：是 Epic 的防火墙把这台机器的 IP 拦了，
    // 云服务器 / VPS 常见。重试没用，换台机器（家里的电脑）登录
    if (response.status === 403 && !json) {
      throw new EpicAuthError('EPIC_BLOCKED', `Epic 拒绝了这台机器的请求（HTTP 403，${what}）：云服务器、VPS 的 IP 常被 Epic 拦截。在家里的电脑上登录 Epic 即可；这台机器照样能看本周免费游戏，领完点「我领好了」`)
    }
    const epicCode = (json && json.errorCode) || ''
    const msg = (json && (json.errorMessage || json.message)) || text.replace(/\s+/g, ' ').slice(0, 120)
    const code = CLIENT_DISABLED.test(epicCode) ? 'EPIC_CLIENT_DISABLED'
      : DEAD_CREDENTIAL.test(epicCode) ? 'EPIC_AUTH_INVALID' : 'EPIC_AUTH_HTTP'
    throw new EpicAuthError(code, `${what}失败（HTTP ${response.status}）${msg ? `：${msg}` : ''}`, { epicCode })
  }
  return json || {}
}

function token(fetchImpl, client, form, what) {
  return call(fetchImpl, `${ACCOUNT_API}/oauth/token`, {
    method: 'POST', headers: { Authorization: basic(client) }, form: { token_type: 'eg1', ...form }, what,
  })
}

async function exchangeCode(fetchImpl, accessToken) {
  const j = await call(fetchImpl, `${ACCOUNT_API}/oauth/exchange`, {
    headers: { Authorization: `bearer ${accessToken}` }, what: '换取 exchange code',
  })
  if (!j.code) throw new EpicAuthError('EPIC_AUTH_HTTP', 'Epic 没返回 exchange code')
  return j.code
}

/** 第 1、2 步：拿设备码 */
export async function startDeviceLogin({ fetchImpl = fetch } = {}) {
  const anon = await token(fetchImpl, EPIC_CLIENTS.switch, { grant_type: 'client_credentials' }, '申请登录')
  const j = await call(fetchImpl, `${ACCOUNT_API}/oauth/deviceAuthorization`, {
    method: 'POST', headers: { Authorization: `bearer ${anon.access_token}` }, form: { prompt: 'login' }, what: '申请设备码',
  })
  if (!j.device_code || !j.user_code) throw new EpicAuthError('EPIC_AUTH_HTTP', 'Epic 没返回设备码')
  return {
    deviceCode: j.device_code,
    userCode: j.user_code,
    verificationUri: j.verification_uri || 'https://www.epicgames.com/activate',
    verificationUriComplete: j.verification_uri_complete || `https://www.epicgames.com/activate?userCode=${j.user_code}`,
    intervalSec: Number.isFinite(Number(j.interval)) && j.interval !== null && Number(j.interval) >= 0 ? Number(j.interval) : 10,
    expiresInSec: Number(j.expires_in) > 0 ? Number(j.expires_in) : 600,
  }
}

/** 第 4 步：轮询，直到用户在网页上确认 */
export async function pollDeviceLogin(device, { fetchImpl = fetch, signal, now = () => Date.now(), wait = sleep } = {}) {
  const deadline = now() + device.expiresInSec * 1000
  let interval = device.intervalSec * 1000
  for (;;) {
    if (signal && signal.aborted) throw new EpicAuthError('EPIC_LOGIN_ABORTED', '登录已取消')
    if (now() >= deadline) throw new EpicAuthError('EPIC_LOGIN_TIMEOUT', '设备码过期了，重新点一次「登录」')
    await wait(interval)
    if (signal && signal.aborted) throw new EpicAuthError('EPIC_LOGIN_ABORTED', '登录已取消')
    try {
      return await token(fetchImpl, EPIC_CLIENTS.switch, { grant_type: 'device_code', device_code: device.deviceCode }, '登录')
    } catch (error) {
      if (/authorization_pending/i.test(error.epicCode || '')) continue
      if (/slow_down/i.test(error.epicCode || '')) { interval += 5000; continue }
      if (error.code === 'EPIC_NETWORK') continue
      throw error
    }
  }
}

/**
 * 第 5 步：登录得到的 token（Switch 客户端）→ 长期有效的 deviceAuth。
 * 依次试 clients：客户端被 Epic 停用就换下一个（exchange code 一次性，每次重新换）。
 */
export async function createDeviceAuth(loginToken, { fetchImpl = fetch, clients = DEVICE_AUTH_CLIENTS } = {}) {
  let lastError = null
  for (const name of clients) {
    try {
      // 登录本来就是 Switch 客户端：直接用，不用再换
      const tok = name === 'switch'
        ? loginToken
        : await token(fetchImpl, EPIC_CLIENTS[name], {
          grant_type: 'exchange_code', exchange_code: await exchangeCode(fetchImpl, loginToken.access_token),
        }, '切换客户端')
      const accountId = tok.account_id || loginToken.account_id
      const j = await call(fetchImpl, `${ACCOUNT_API}/public/account/${encodeURIComponent(accountId)}/deviceAuth`, {
        method: 'POST', headers: { Authorization: `bearer ${tok.access_token}` }, what: '创建长期登录',
      })
      if (!j.deviceId || !j.secret) throw new EpicAuthError('EPIC_AUTH_HTTP', 'Epic 没返回 deviceAuth')
      return {
        accountId: String(j.accountId || accountId),
        deviceId: String(j.deviceId),
        secret: String(j.secret),
        displayName: String(loginToken.displayName || tok.displayName || ''),
        client: name,
      }
    } catch (error) {
      // 客户端停用 / 这个客户端没权限建 deviceAuth：换下一个；别的错直接报
      if (error.code === 'EPIC_CLIENT_DISABLED' || /missing_permission|not_allowed|forbidden/i.test(error.epicCode || '')) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError || new EpicAuthError('EPIC_AUTH_HTTP', '没有可用的 Epic 客户端来保存长期登录')
}

/** 用 deviceAuth 换一个启动器客户端的 token（能读游戏库） */
export async function launcherToken(auth, { fetchImpl = fetch } = {}) {
  // deviceAuth 只认建它的那个客户端；没记的（理论上没有）按 Android 算
  const client = EPIC_CLIENTS[auth.client] ? auth.client : 'android'
  let first
  try {
    first = await token(fetchImpl, EPIC_CLIENTS[client], {
      grant_type: 'device_auth', account_id: auth.accountId, device_id: auth.deviceId, secret: auth.secret,
    }, '登录')
  } catch (error) {
    // 建 deviceAuth 的客户端后来被 Epic 停用了：这份长期登录作废，只能重新登录（会自动换个客户端建）
    if (error.code === 'EPIC_CLIENT_DISABLED') {
      throw new EpicAuthError('EPIC_AUTH_INVALID', 'Epic 停用了这个账号当初的登录方式，重新登录一次即可', { epicCode: error.epicCode })
    }
    throw error
  }
  const code = await exchangeCode(fetchImpl, first.access_token)
  const launcher = await token(fetchImpl, EPIC_CLIENTS.launcher, { grant_type: 'exchange_code', exchange_code: code }, '切换到启动器')
  return {
    accessToken: launcher.access_token,
    accountId: launcher.account_id || auth.accountId,
    displayName: launcher.displayName || first.displayName || '',
  }
}

/** 账号拥有的东西：catalogItemId 集合 */
export async function fetchOwnedItems(tok, { fetchImpl = fetch } = {}) {
  const owned = new Set()
  for (let start = 0; start < 50 * PAGE; start += PAGE) {
    const url = `${ENTITLEMENT_API}/account/${encodeURIComponent(tok.accountId)}/entitlements?start=${start}&count=${PAGE}`
    const page = await call(fetchImpl, url, { headers: { Authorization: `bearer ${tok.accessToken}` }, what: '读游戏库' })
    const list = Array.isArray(page) ? page : []
    for (const e of list) {
      if (!e || e.active === false) continue
      if (e.catalogItemId) owned.add(String(e.catalogItemId))
    }
    if (list.length < PAGE) break
  }
  return owned
}

/** 账号注册的国家（决定哪些游戏能领，有的锁区）。读不到返回 ''，不影响别的 */
export async function accountCountry(tok, { fetchImpl = fetch } = {}) {
  try {
    const j = await call(fetchImpl, `${ACCOUNT_API}/public/account/${encodeURIComponent(tok.accountId)}`, {
      headers: { Authorization: `bearer ${tok.accessToken}` }, what: '读账号地区',
    })
    const c = String((j && j.country) || '').trim().toUpperCase()
    return /^[A-Z]{2}$/.test(c) ? c : ''
  } catch {
    return ''
  }
}

/** 一步到位：deviceAuth → 拥有的 catalogItemId 集合 + 显示名 + 账号地区 */
export async function ownedItemsOf(auth, { fetchImpl = fetch } = {}) {
  const tok = await launcherToken(auth, { fetchImpl })
  const owned = await fetchOwnedItems(tok, { fetchImpl })
  const country = await accountCountry(tok, { fetchImpl })
  return { owned, displayName: tok.displayName, country }
}
