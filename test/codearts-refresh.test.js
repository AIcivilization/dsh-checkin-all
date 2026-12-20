import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAccount, listAccounts } from '../lib/checkin-secrets.js'
import { createCodeArtsProvider, fetchCodeArtsInfo, fetchCodeArtsActivities, codeartsCheckin, signRequest } from '../lib/providers/codearts.js'
import {
  generateDpopKeyPair, generatePkcePair, signDpopJws,
  startCodeArtsOAuth, ensureFreshCodeArtsCredential, needsRefresh, fetchCallerUserName,
} from '../lib/providers/codearts-refresh.js'

const TOKEN_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
const IDENTITY_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v5/caller-identity'
const SNAP = 'https://snap-access.cn-north-4.myhuaweicloud.com'

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data), json: async () => data }
}

async function withTempEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dca-codearts-'))
  const env = { ...process.env, HOME: dir, DSH_CHECKIN_ALL_HOME: join(dir, 'plugin') }
  try { return await fn(env) } finally { await rm(dir, { recursive: true, force: true }) }
}

function tokenPayload({ refresh = 'NEW_REFRESH', minutes = 120, suffix = 'NEW' } = {}) {
  return {
    ...(refresh ? { refresh_token: refresh } : {}),
    credentials: {
      access_key_id: `${suffix}_AK`,
      secret_access_key: `${suffix}_SK`,
      security_token: `${suffix}_ST`,
      expiration: new Date(Date.now() + minutes * 60_000).toISOString(),
    },
  }
}

async function addRefreshable(env, overrides = {}) {
  return addAccount('codearts', {
    name: '主号',
    user_name: 'alice',
    access_key_id: 'OLD_AK',
    secret_access_key: 'OLD_SK',
    security_token: 'OLD_ST',
    expires_at: '2020-01-01T00:00:00.000Z',
    refresh_token: 'OLD_REFRESH',
    code_verifier: 'verifier-value',
    dpop_private_key_jwk: generateDpopKeyPair().privateKeyJwk,
    ...overrides,
  }, env)
}

test('CodeArts PKCE + DPoP：挑战值和 ES256 proof 可独立验签', () => {
  const pkce = generatePkcePair()
  assert.ok(pkce.codeVerifier.length >= 43)
  assert.equal(pkce.codeChallenge, createHash('sha256').update(pkce.codeVerifier).digest('base64url'))

  const pair = generateDpopKeyPair()
  const token = signDpopJws(pair, 'POST', TOKEN_ENDPOINT)
  const [encodedHeader, encodedPayload, encodedSignature] = token.split('.')
  const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString())
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString())
  assert.equal(header.alg, 'ES256')
  assert.equal(header.typ, 'dpop+jwt')
  assert.deepEqual(header.jwk, pair.publicKeyJwk)
  assert.equal(payload.htm, 'POST')
  assert.equal(payload.htu, TOKEN_ENDPOINT)
  assert.ok(Math.abs(payload.iat - Math.floor(Date.now() / 1000)) <= 1)
  assert.match(payload.jti, /^[0-9a-f]{64}$/)
  const publicKey = createPublicKey({ key: header.jwk, format: 'jwk' })
  const valid = cryptoVerify('sha256', Buffer.from(`${encodedHeader}.${encodedPayload}`), {
    key: publicKey, dsaEncoding: 'ieee-p1363',
  }, Buffer.from(encodedSignature, 'base64url'))
  assert.equal(valid, true)
})

test('CodeArts 账户统计接口的顶层对象不再被误读为空 data，并可完成领取确认', async () => {
  const realFetch = globalThis.fetch
  const calls = []
  let daily = { campaignId: 34, type: 'USER_LOGIN', title: '每日签到领50积分', benefitAmount: 50, claimable: true, status: 'ELIGIBLE' }
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    calls.push({ path: u.pathname + u.search, method: init.method || 'GET', headers: init.headers || {}, body: init.body })
    if (u.pathname === '/snap-manager/v1/statistics/plugin') {
      // 与线上一致：统计接口直接返回业务对象，没有 { code, data } 外壳。
      return jsonResponse({
        metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 4550, package_credit_used: 4540, package_credit_remain: 10 }],
        package: { package_name_cn: '体验版', is_credit_package: true, is_token_package: false },
      })
    }
    if (u.pathname === '/v1/ops/delivery') return jsonResponse({ code: 0, message: 'ok', data: { items: [daily] } })
    if (u.pathname === '/v1/ops/claim') return jsonResponse({ code: 0, data: { id: 'benefit-1', benefitAmount: 50 } })
    if (u.pathname === '/v1/ops/confirm') return jsonResponse({ code: 0, data: {} })
    throw new Error(`unexpected URL ${url}`)
  }
  const cred = { access_key_id: 'AK', secret_access_key: 'SK', security_token: 'ST', expires_at: '2099-01-01T00:00:00Z' }
  try {
    const info = await fetchCodeArtsInfo(cred)
    assert.deepEqual(info, { isCreditPackage: true, isTokenPackage: false, remaining: 10, packageName: '体验版' })
    const activities = await fetchCodeArtsActivities(cred)
    assert.equal(activities[0].claimable, true)
    calls.length = 0
    assert.equal((await codeartsCheckin(cred)).state, 'signed')
    assert.deepEqual(calls.map((c) => c.path), [
      '/snap-manager/v1/statistics/plugin', '/v1/ops/delivery?channel=IDE', '/v1/ops/claim', '/v1/ops/confirm',
    ])
    assert.equal(calls[2].method, 'POST')
    assert.equal(calls[2].body, JSON.stringify({ campaignId: '34', channel: 'IDE' }))
    assert.equal(calls[3].body, JSON.stringify({ campaignId: '34' }))
    assert.match(calls[0].headers.Authorization, /^SDK-HMAC-SHA256 Access=AK,/)

    // 已领过的状态仍靠 claimable + status 判断，不重复 POST。
    calls.length = 0
    daily = { ...daily, claimable: false, status: 'CONSUMED' }
    assert.deepEqual(await codeartsCheckin(cred), { state: 'already' })
    assert.deepEqual(calls.map((c) => c.path), ['/snap-manager/v1/statistics/plugin', '/v1/ops/delivery?channel=IDE'])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('CodeArts 静默续期：轮换临时密钥和 refresh_token，写回原账号且不动其他账号', async () => {
  await withTempEnv(async (env) => {
    const old = await addRefreshable(env)
    const other = await addAccount('codearts', {
      name: '小号', access_key_id: 'OTHER_AK', secret_access_key: 'OTHER_SK', security_token: 'OTHER_ST', expires_at: '2099-01-01T00:00:00Z',
    }, env)
    const calls = []
    const fetcher = async (url, init) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body })
      return jsonResponse(tokenPayload({ refresh: 'ROTATED_REFRESH' }))
    }
    const fresh = await ensureFreshCodeArtsCredential(old, { env, force: true, fetcher })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, TOKEN_ENDPOINT)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded')
    assert.ok(signDpopJws(generateDpopKeyPair(), 'POST', TOKEN_ENDPOINT))
    const form = new URLSearchParams(calls[0].body)
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('client_id'), 'codearts-agent')
    assert.equal(form.get('refresh_token'), 'OLD_REFRESH')
    assert.equal(form.get('code_verifier'), 'verifier-value')
    assert.equal(fresh.access_key_id, 'NEW_AK')
    assert.equal(fresh.refresh_token, 'ROTATED_REFRESH')
    const stored = await listAccounts('codearts', env)
    assert.equal(stored.length, 2)
    const saved = stored.find((a) => a.id === old.id)
    assert.equal(saved.access_key_id, 'NEW_AK')
    assert.equal(saved.secret_access_key, 'NEW_SK')
    assert.equal(saved.security_token, 'NEW_ST')
    assert.equal(saved.refresh_token, 'ROTATED_REFRESH')
    assert.equal(saved.name, '主号')
    assert.equal(saved.code_verifier, 'verifier-value')
    assert.deepEqual(saved.dpop_private_key_jwk, old.dpop_private_key_jwk)
    assert.ok(saved.refreshedAt)
    assert.deepEqual(stored.find((a) => a.id === other.id), other)
  })
})

test('CodeArts 续期令牌只消费一次：并发调用只发一次刷新请求', async () => {
  await withTempEnv(async (env) => {
    const old = await addRefreshable(env)
    let count = 0
    const fetcher = async () => {
      count += 1
      await new Promise((resolve) => setTimeout(resolve, 80))
      return jsonResponse(tokenPayload({ refresh: 'ONLY_ONCE' }))
    }
    const [a, b] = await Promise.all([
      ensureFreshCodeArtsCredential(old, { env, fetcher }),
      ensureFreshCodeArtsCredential(old, { env, fetcher }),
    ])
    assert.equal(count, 1)
    assert.equal(a.access_key_id, 'NEW_AK')
    assert.equal(b.access_key_id, 'NEW_AK')
    assert.equal((await listAccounts('codearts', env))[0].refresh_token, 'ONLY_ONCE')
  })
})

test('CodeArts 续期失败分类：refresh_token 失效需重登，短暂故障且旧凭据有效时继续用旧值', async () => {
  await withTempEnv(async (env) => {
    const old = await addRefreshable(env)
    let calls = 0
    const terminal = async () => { calls += 1; return jsonResponse({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400) }
    await assert.rejects(ensureFreshCodeArtsCredential(old, { env, fetcher: terminal }), (error) => error.code === 'CODEARTS_REFRESH_EXPIRED')
    assert.equal(calls, 1)
    assert.equal((await listAccounts('codearts', env))[0].access_key_id, 'OLD_AK')
  })
  await withTempEnv(async (env) => {
    const soon = new Date(Date.now() + 5 * 60_000).toISOString()
    const old = await addRefreshable(env, { expires_at: soon })
    assert.equal(needsRefresh(old), true)
    let calls = 0
    const transient = async () => { calls += 1; return jsonResponse({ error: 'server_error' }, 502) }
    const stillUsable = await ensureFreshCodeArtsCredential(old, { env, fetcher: transient })
    assert.equal(stillUsable.access_key_id, 'OLD_AK')
    assert.equal(calls, 1)
  })
  await withTempEnv(async (env) => {
    const expired = await addRefreshable(env)
    let calls = 0
    const transient = async () => { calls += 1; return jsonResponse({ error: 'server_error' }, 502) }
    await assert.rejects(ensureFreshCodeArtsCredential(expired, { env, fetcher: transient }), (error) => error.code === 'CODEARTS_REFRESH_FAILED' && error.message.includes('HTTP 502'))
    assert.equal(calls, 1)
    assert.equal((await listAccounts('codearts', env))[0].access_key_id, 'OLD_AK')
  })
})

test('CodeArts 身份查询按华为签名规范补尾斜杠，并从 principal_urn 解析账号名', async () => {
  const FIXED = new Date('2026-12-20T14:00:00.000Z')
  const RealDate = Date
  class FrozenDate extends RealDate {
    constructor(...args) { args.length === 0 ? super(FIXED.getTime()) : super(...args) }
    static now() { return FIXED.getTime() }
  }
  const cred = { access_key_id: 'AK_ID', secret_access_key: 'SK_SECRET', security_token: 'ST_TOKEN' }
  let captured
  globalThis.Date = FrozenDate
  try {
    assert.equal(needsRefresh({ ...cred, refresh_token: 'r', code_verifier: 'v', dpop_private_key_jwk: {}, expires_at: '2026-12-20T14:05:00Z' }), true)
    assert.equal(needsRefresh({ ...cred, refresh_token: 'r', code_verifier: 'v', dpop_private_key_jwk: {}, expires_at: '2026-12-20T15:00:00Z' }), false)
    const name = await fetchCallerUserName(cred, async (url, init) => {
      captured = { url: String(url), headers: init.headers }
      return jsonResponse({ principal_urn: 'urn:huawei:iam::123456:user/alice', principal_id: 'uid' })
    })
    assert.equal(name, 'alice')
    assert.equal(captured.url, IDENTITY_ENDPOINT)
    const expected = signRequest({ ak: cred.access_key_id, sk: cred.secret_access_key, securityToken: cred.security_token, method: 'GET', url: IDENTITY_ENDPOINT })
    assert.equal(captured.headers.Authorization, expected.Authorization)
    assert.equal(captured.headers['x-sdk-date'], expected['x-sdk-date'])
    assert.equal(captured.headers['x-sdk-content-sha256'], expected['x-sdk-content-sha256'])
  } finally {
    globalThis.Date = RealDate
  }
})

test('CodeArts 新版 OAuth：授权码兑换 refresh_token，再查真实账号名', async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url) === TOKEN_ENDPOINT) return jsonResponse(tokenPayload({ refresh: 'LOGIN_REFRESH' }), 200)
    if (String(url) === IDENTITY_ENDPOINT) return jsonResponse({ principal_urn: 'urn:huawei:iam::123:user/bob' })
    throw new Error(`unexpected URL ${url}`)
  }
  const started = await startCodeArtsOAuth({ timeoutMs: 3000, fetcher })
  try {
    const u = new URL(started.loginUrl)
    assert.equal(u.origin + u.pathname, 'https://codearts.huaweicloud.com/portal/authorize')
    assert.equal(u.searchParams.get('client_id'), 'codearts-agent')
    assert.equal(u.searchParams.get('code_challenge_method'), 'SHA-256')
    assert.equal(u.searchParams.get('plugin-name'), 'snap_AIIDE')
    const port = u.searchParams.get('port')
    assert.ok(Number(port) >= 10000)
    const cb = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=auth-code-123`, { redirect: 'manual' })
    assert.equal(cb.status, 307)
    assert.match(cb.headers.get('location'), /login_succeed=true/)
    const cred = await started.done
    assert.equal(cred.user_name, 'bob')
    assert.equal(cred.refresh_token, 'LOGIN_REFRESH')
    assert.equal(cred.access_key_id, 'NEW_AK')
    const tokenCall = calls.find((c) => c.url === TOKEN_ENDPOINT)
    const form = new URLSearchParams(tokenCall.init.body)
    assert.equal(form.get('grant_type'), 'authorization_code')
    assert.equal(form.get('code'), 'auth-code-123')
    assert.equal(form.get('redirect_uri'), `http://127.0.0.1:${port}/oauth/callback`)
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), u.searchParams.get('code_challenge'))
    assert.match(tokenCall.init.headers.DPoP, /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  } finally {
    await started.close()
  }
})

test('CodeArts 已过期凭据在 provider 查询状态前自动续期，并向接口发送新 AK', async () => {
  await withTempEnv(async (env) => {
    const old = await addRefreshable(env)
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url)
      calls.push({ url: target, headers: init.headers || {} })
      if (target === TOKEN_ENDPOINT) return jsonResponse(tokenPayload({ refresh: 'NEXT_REFRESH' }))
      if (target.startsWith(`${SNAP}/snap-manager/v1/statistics/plugin`)) {
        return jsonResponse({ metrics: [{ name: 'usageTotalPackageCredit', package_credit_remain: 7 }], package: { is_credit_package: true, package_name_cn: '体验版' } })
      }
      throw new Error(`unexpected URL ${target}`)
    }
    try {
      const provider = createCodeArtsProvider({ env })
      const account = await provider.account()
      assert.equal(account.loggedIn, true)
      assert.equal(account.label, '已配置')
      assert.equal(account.remaining, 7)
      assert.equal(calls.filter((c) => c.url === TOKEN_ENDPOINT).length, 1)
      const apiCall = calls.find((c) => c.url.includes('/statistics/plugin'))
      assert.match(apiCall.headers.Authorization, /Access=NEW_AK,/)
      assert.equal(apiCall.headers['x-security-token'], 'NEW_ST')
      const saved = (await listAccounts('codearts', env))[0]
      assert.equal(saved.refresh_token, 'NEXT_REFRESH')
      assert.equal(saved.access_key_id, 'NEW_AK')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('CodeArts token 响应缺少 credentials 时仅保留错误码信息，不把令牌写进错误消息', async () => {
  await withTempEnv(async (env) => {
    await addRefreshable(env)
    const fetcher = async () => jsonResponse({ error: 'invalid_request', error_description: 'bad DPoP proof' }, 400)
    const old = (await listAccounts('codearts', env))[0]
    await assert.rejects(ensureFreshCodeArtsCredential(old, { env, fetcher }), (error) => {
      assert.equal(error.code, 'CODEARTS_REFRESH_FAILED')
      assert.match(error.message, /HTTP 400/)
      assert.ok(!error.message.includes('OLD_REFRESH'))
      return true
    })
    assert.equal((await listAccounts('codearts', env))[0].refresh_token, 'OLD_REFRESH')
  })
})
