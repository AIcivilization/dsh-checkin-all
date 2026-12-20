// lib/providers/codearts-refresh.js — CodeArts 可续期登录（IAM OAuth：PKCE + DPoP）。
//
// 旧的 ticket 登录只换到约 24 小时的临时 AK/SK/security_token，没有 refresh_token，
// 到期只能让用户重新点登录。新版官方授权流程会额外返回 refresh_token 与 DPoP 密钥；
// 用它们可以在后台换到新的临时凭据，从而每天自动签到而不必重新打开客户端。
//
// 仅使用 Node 内置 crypto，不增加第三方依赖。授权码和 refresh_token 不会写日志。
// OAuth 参数与轮换流程参考 anye-99/dsh-codearts-auth（MIT）的公开实现，并用内置 crypto 重写。

import {
  createHash, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign,
} from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { listAccounts, patchAccount } from '../checkin-secrets.js'
import { withFileLock } from '../lock.js'
import { pluginHome } from '../paths.js'

const CLIENT_ID = 'codearts-agent'
const REDIRECT_PATH = '/oauth/callback'
const TOKEN_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
const PORTAL_AUTHORIZE = 'https://codearts.huaweicloud.com/portal/authorize'
const PORTAL_LOGIN = 'https://codearts.huaweicloud.com/portal/login'
const PLUGIN_NAME = 'snap_AIIDE'
const PLUGIN_VERSION = '5.2.0'
const TOKEN_TIMEOUT_MS = 60_000
/** 临时 AK/SK/security_token 只剩 10 分钟就提前换新；refresh_token 本身可以长期续期。 */
const REFRESH_SKEW_MS = 10 * 60_000

export class CodeArtsRefreshError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CodeArtsRefreshError'
    this.code = code
  }
}

const b64url = (value) => Buffer.from(value).toString('base64url')

/** PKCE：验证器 + SHA-256 挑战。 */
export function generatePkcePair() {
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

/** ES256（P-256）DPoP 密钥对，JWK 形式。 */
export function generateDpopKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const privateKeyJwk = privateKey.export({ format: 'jwk' })
  const exportedPublic = publicKey.export({ format: 'jwk' })
  const publicKeyJwk = {
    kty: exportedPublic.kty, crv: exportedPublic.crv, x: exportedPublic.x, y: exportedPublic.y,
  }
  return { privateKeyJwk, publicKeyJwk }
}

export function keyPairFromStoredJwk(jwk) {
  return {
    privateKeyJwk: jwk,
    publicKeyJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  }
}

/** DPoP proof：ES256 签名的 JWT，绑定 HTTP 方法和完整 URL。 */
export function signDpopJws(keyPair, htm, htu) {
  const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'dpop+jwt', jwk: keyPair.publicKeyJwk }))
  const payload = b64url(JSON.stringify({
    htm, htu, iat: Math.floor(Date.now() / 1000), jti: randomBytes(32).toString('hex'),
  }))
  const signingInput = `${header}.${payload}`
  const key = createPrivateKey({ key: keyPair.privateKeyJwk, format: 'jwk' })
  const signature = cryptoSign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' })
  return `${signingInput}.${signature.toString('base64url')}`
}

/** POST /v1/oauth2/tokens：授权码或 refresh_token 换临时凭据。 */
export async function requestToken(body, keyPair, fetcher = fetch) {
  let response
  try {
    response = await fetcher(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        DPoP: signDpopJws(keyPair, 'POST', TOKEN_ENDPOINT),
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    })
  } catch (error) {
    throw new CodeArtsRefreshError('CODEARTS_TOKEN_NETWORK', `CodeArts 凭据续期连不上：${error.message}`)
  }
  let data = null
  try { data = await response.json() } catch { /* 非 JSON */ }
  if (!response.ok || !data?.credentials?.access_key_id) {
    const detail = [data?.error, data?.error_code, data?.error_msg || data?.error_description]
      .filter(Boolean).join(' ').slice(0, 180)
    const invalidRefresh = data?.error === 'invalid_grant'
      || String(data?.error_code || '').includes('ExpiredRefreshToken')
    throw new CodeArtsRefreshError(
      invalidRefresh ? 'CODEARTS_REFRESH_EXPIRED' : 'CODEARTS_REFRESH_FAILED',
      invalidRefresh
        ? 'CodeArts 自动续期授权已失效，请重新登录一次'
        : `CodeArts 自动续期失败（HTTP ${response.status}${detail ? `：${detail}` : ''}）`,
    )
  }
  return data
}

export function credentialFromTokenResponse(token, pkce, keyPair) {
  const c = token.credentials || {}
  return {
    access_key_id: c.access_key_id || '',
    secret_access_key: c.secret_access_key || '',
    security_token: c.security_token || '',
    expires_at: c.expiration || c.expires_at || '',
    ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
    code_verifier: pkce.codeVerifier,
    dpop_private_key_jwk: keyPair.privateKeyJwk,
  }
}

/** 用新凭据调 IAM caller-identity，拿到真实账号名（不依赖用户手填）。 */
export async function fetchCallerUserName(credential, fetcher = fetch) {
  const url = 'https://sts.cn-north-4.myhuaweicloud.com/v5/caller-identity'
  const date = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const emptyHash = createHash('sha256').update(new Uint8Array()).digest('hex')
  const signed = new Map([
    ['host', new URL(url).host],
    ['x-sdk-date', date],
    ['x-sdk-content-sha256', emptyHash],
    ['x-security-token', credential.security_token || ''],
  ])
  const keys = [...signed.keys()].sort()
  // 华为 APIG 的签名规范要求：参与签名的 URI 必须带尾斜杠，实际请求 URL 不带。
  const canonical = ['GET', '/v5/caller-identity/', '', keys.map((k) => `${k}:${signed.get(k)}`).join('\n'), '', keys.join(';'), emptyHash].join('\n')
  const stringToSign = ['SDK-HMAC-SHA256', date, createHash('sha256').update(canonical).digest('hex')].join('\n')
  const signature = createHmac('sha256', credential.secret_access_key).update(stringToSign).digest('hex')
  const headers = {}
  for (const [k, v] of signed) if (k !== 'host') headers[k] = v
  headers.Authorization = `SDK-HMAC-SHA256 Access=${credential.access_key_id},SignedHeaders=${keys.join(';')},Signature=${signature}`
  headers.Accept = 'application/json'
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new CodeArtsRefreshError('CODEARTS_IDENTITY_FAILED', `CodeArts 身份查询失败（HTTP ${response.status}）`)
  const data = await response.json()
  const urn = String(data.principal_urn || '')
  let name = urn ? urn.slice(urn.lastIndexOf(':') + 1) : ''
  if (name.includes('/')) name = name.slice(name.indexOf('/') + 1)
  return name || String(data.user_name || '')
}

function listenHigh(server) {
  return new Promise((resolve, reject) => {
    let attempts = 0
    const tryPort = () => {
      const port = 10_000 + Math.floor(Math.random() * 50_000)
      const onError = (error) => {
        if (error.code === 'EADDRINUSE' && ++attempts < 20) { tryPort(); return }
        reject(error)
      }
      server.once('error', onError)
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError)
        resolve(port)
      })
    }
    tryPort()
  })
}

/**
 * 启动新版 IAM OAuth 浏览器授权。返回 { loginUrl, done, close }：
 * done 兑现为可直接保存的凭据（含 refresh_token / code_verifier / dpop_private_key_jwk / user_name）。
 */
export async function startCodeArtsOAuth({ timeoutMs = 180_000, fetcher = fetch } = {}) {
  const pkce = generatePkcePair()
  const keyPair = generateDpopKeyPair()
  const ticketId = randomBytes(32).toString('hex')
  let settle
  let finished = false
  let timer = null
  const done = new Promise((resolve, reject) => { settle = { resolve, reject } })
  done.catch(() => { /* 调用方稍后 await；避免超时提前变成 unhandled rejection */ })

  const finish = (ok, value) => {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    server.close()
    if (ok) settle.resolve(value)
    else settle.reject(value)
  }

  const server = createServer((req, res) => {
    void (async () => {
      let url
      try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch { res.writeHead(400).end('Bad request'); return }
      if (url.pathname !== REDIRECT_PATH) { res.writeHead(404).end('Not found'); return }
      const oauthError = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      if (oauthError || !code) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('登录未完成，请回到 DSH 重新发起。')
        finish(false, new CodeArtsRefreshError('CODEARTS_OAUTH_DENIED', `CodeArts 授权未完成：${oauthError || '缺少授权码'}`))
        return
      }
      try {
        const port = req.socket.localPort
        const token = await requestToken({
          client_id: CLIENT_ID,
          code,
          code_verifier: pkce.codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: `http://127.0.0.1:${port}${REDIRECT_PATH}`,
        }, keyPair, fetcher)
        const credential = credentialFromTokenResponse(token, pkce, keyPair)
        if (!credential.refresh_token) {
          throw new CodeArtsRefreshError('CODEARTS_NO_REFRESH_TOKEN', '华为云未返回续期令牌，请重试一次授权')
        }
        credential.user_name = await fetchCallerUserName(credential, fetcher).catch(() => '')
        res.writeHead(307, { Location: `${PORTAL_LOGIN}?login_succeed=true&uri_scheme=${CLIENT_ID}&locale=zh-cn` }).end()
        finish(true, credential)
      } catch (error) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end('换取凭据失败，请回到 DSH 查看提示并重试。')
        finish(false, error)
      }
    })()
  })

  let port
  try {
    port = await listenHigh(server)
  } catch (error) {
    throw new CodeArtsRefreshError('CODEARTS_NO_PORT', `CodeArts 授权回调端口启动失败：${error.message}`)
  }
  timer = setTimeout(() => {
    finish(false, new CodeArtsRefreshError('CODEARTS_OAUTH_TIMEOUT', 'CodeArts 授权超时，请重新点登录'))
  }, timeoutMs)
  timer.unref?.()
  const loginUrl = `${PORTAL_AUTHORIZE}?theme=2&locale=zh-cn&uri_scheme=${CLIENT_ID}&client_id=${CLIENT_ID}`
    + `&port=${port}&code_challenge=${pkce.codeChallenge}&code_challenge_method=SHA-256`
    + `&ticket_id=${ticketId}&plugin-name=${PLUGIN_NAME}&plugin-version=${PLUGIN_VERSION}`
  return { loginUrl, done, close: () => finish(false, new CodeArtsRefreshError('CODEARTS_OAUTH_CANCELLED', '已取消 CodeArts 登录')) }
}

export function hasRefreshMaterial(credential) {
  return Boolean(credential && credential.refresh_token && credential.code_verifier && credential.dpop_private_key_jwk)
}

export function needsRefresh(credential, now = Date.now()) {
  if (!hasRefreshMaterial(credential)) return false
  const expiresAt = Date.parse(credential.expires_at || '')
  return !Number.isFinite(expiresAt) || expiresAt - now <= REFRESH_SKEW_MS
}

/**
 * 在每次签名前确保临时凭据仍新鲜。refresh_token 会轮换且只能消费一次，所以：
 *   - 按账号跨进程文件锁串行；
 *   - 拿到锁后重读 secrets，别处已经续过就直接用新值；
 *   - 新凭据原子写回原账号，不丢备注和其他账号。
 * 没有 refresh_token 的旧 ticket 凭据原样返回，保持向后兼容。
 */
export async function ensureFreshCodeArtsCredential(credential, { env = process.env, force = false, fetcher = fetch } = {}) {
  if (!credential || !hasRefreshMaterial(credential)) return credential
  if (!force && !needsRefresh(credential)) return credential
  const lockKey = String(credential.id || credential.user_name || 'account').replace(/[^\w.-]/g, '_')
  const lockPath = join(pluginHome(env), 'locks', `refresh-codearts-${lockKey}.lock`)
  return withFileLock(lockPath, async () => {
    const accounts = await listAccounts('codearts', env)
    const current = accounts.find((a) => (credential.id && String(a.id) === String(credential.id))
      || (credential.user_name && a.user_name === credential.user_name))
    if (!current || !hasRefreshMaterial(current)) return credential
    // 等锁期间另一个进程可能已经完成轮换：新到期时间 / 新 access key 都表明无需重复消费令牌。
    if (!force && !needsRefresh(current)) return { ...current }
    const keyPair = keyPairFromStoredJwk(current.dpop_private_key_jwk)
    let token
    try {
      token = await requestToken({
        client_id: CLIENT_ID,
        code_verifier: current.code_verifier,
        grant_type: 'refresh_token',
        refresh_token: current.refresh_token,
      }, keyPair, fetcher)
    } catch (error) {
      // 瞬时网络/网关故障且旧凭据还没真过期：先继续用旧凭据，下次调用再试续期。
      // refresh_token 失效是终态，必须交给上层提示重新登录。
      const remaining = Date.parse(current.expires_at || '') - Date.now()
      if (error.code !== 'CODEARTS_REFRESH_EXPIRED' && Number.isFinite(remaining) && remaining > 0) return { ...current }
      throw error
    }
    const fresh = credentialFromTokenResponse(token, { codeVerifier: current.code_verifier }, keyPair)
    if (!fresh.access_key_id || !fresh.secret_access_key || !fresh.security_token) {
      throw new CodeArtsRefreshError('CODEARTS_REFRESH_BAD_RESPONSE', 'CodeArts 续期返回的凭据不完整，请重新登录一次')
    }
    if (!fresh.refresh_token) fresh.refresh_token = current.refresh_token
    const now = new Date().toISOString()
    const patch = {
      access_key_id: fresh.access_key_id,
      secret_access_key: fresh.secret_access_key,
      security_token: fresh.security_token,
      expires_at: fresh.expires_at,
      refresh_token: fresh.refresh_token,
      code_verifier: current.code_verifier,
      dpop_private_key_jwk: current.dpop_private_key_jwk,
      refreshedAt: now,
    }
    if (!current.id) throw new CodeArtsRefreshError('CODEARTS_REFRESH_NO_ACCOUNT', 'CodeArts 续期找不到对应的已保存账号')
    await patchAccount('codearts', current.id, patch, env)
    return { ...current, ...patch }
  }, { timeoutMs: 30_000, staleMs: 2 * 60_000 })
}
