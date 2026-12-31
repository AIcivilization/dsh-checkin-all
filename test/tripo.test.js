import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { listAccounts, secretsPath } from '../lib/checkin-secrets.js'
import { createTripoProvider, saveTripoAccount } from '../lib/providers/tripo.js'
import { Runner } from '../lib/runner.js'
import { loadState, pendingAccounts, providerDoneToday } from '../lib/store.js'
import { createHandler } from '../lib/server.js'
import { normalizeCustomService } from '../lib/custom-services.js'

const cn = { region: 'cn', session: 'mock-cn-session', name: '主号' }
const global = { region: 'global', session: 'mock-global-session', name: '小号' }
const login = { ok: true, data: { jwt: 'mock-temporary-jwt' } }
const success = { error: { code: 0, message: '' } }
const pending = { ...success, status: { checkedToday: false, checkinNum: 0 } }
const done = { ...success, status: { checkedToday: true, checkinNum: 1 } }
const reward = { ...done, result: 'CHECKIN_RESULT_GRANTED', rewardCredits: '50' }

async function fresh(t) {
  const home = await mkdtemp(join(tmpdir(), 'checkin-tripo-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { DSH_CHECKIN_ALL_HOME: home }
  return { env, provider: createTripoProvider({ env }), runner: new Runner({ env }) }
}

function mockCalls(t, ...replies) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, ...init, headers: new Headers(init.headers) })
    const next = replies.shift()
    if (next instanceof Error) throw next
    return next instanceof Response ? next : Response.json(next)
  })
  return calls
}

test('Tripo：未配置时不联网，内置 id 不能与自定义服务重名', async t => {
  const { provider, runner } = await fresh(t)
  const calls = mockCalls(t)
  assert.equal(await provider.needsLogin(), true)
  assert.equal((await runner.run('tripo')).outcome, 'needs_login')
  await assert.rejects(provider.panel(), /ory_kratos_session/)
  assert.throws(() => normalizeCustomService({ id: 'tripo', name: 'demo', checkin: { url: 'https://example.com' } }), /重名/)
  assert.equal(calls.length, 0)
})

for (const [entry, host, auth] of [[cn, 'tripo3d.com', 'auth-cn'], [global, 'tripo3d.ai', 'auth']]) {
  test(`Tripo：${host} 只向对应区域认证，识别成功回执并按北京日期记账`, async t => {
    const { env, provider, runner } = await fresh(t)
    await saveTripoAccount(entry, env)
    const calls = mockCalls(t, login, pending, reward, login, done)
    assert.equal((await provider.account()).loggedIn, true)
    assert.equal(calls.length, 0)
    const [r, concurrent] = await Promise.all([runner.run('tripo'), runner.run('tripo')])
    assert.equal(r, concurrent)
    assert.equal(r.outcome, 'claimed')
    assert.equal(r.points, 50)
    assert.equal(r.panel.today.points, 50)
    assert.equal(r.panel.today.status, 3)
    assert.equal(r.timeZone, 'Asia/Shanghai')
    assert.equal(calls.length, 3)
    assert.equal(calls[0].url, `https://${auth}.${host}/identity/session/refresh`)
    assert.equal(calls[0].headers.get('cookie'), `ory_kratos_session=${entry.session}`)
    assert.equal(calls[0].headers.get('origin'), `https://studio.${host}`)
    assert.equal(calls[0].headers.has('X-Auth-Token'), false)
    for (const c of calls) {
      assert.equal(c.redirect, 'error')
      assert.equal(c.method, 'POST')
    }
    for (const [i, method] of ['GetCheckinStatus', 'Checkin'].entries()) {
      const c = calls[i + 1]
      assert.equal(c.url, `https://msapi.${host}/ms/app/api`)
      assert.equal(c.headers.has('cookie'), false)
      assert.equal(c.headers.get('X-Auth-Token'), login.data.jwt)
      assert.equal(c.headers.get('X-Micro-Method'), `/tripo.app.api.bff.CheckinService/${method}`)
      assert.equal(c.headers.get('X-Time-Zone'), 'Asia/Shanghai')
      assert.equal(c.body, '{}')
    }
    assert.equal((await runner.run('tripo')).outcome, 'already_claimed')
    assert.equal(calls.length, 5)
    const state = await loadState(env)
    assert.equal(state.providers.tripo.totalPoints, 50)
    assert.ok(providerDoneToday(state, 'tripo'))
    assert.doesNotMatch(JSON.stringify([state, r, await provider.account()]), /mock-/)
    assert.doesNotMatch(await readFile(secretsPath(env), 'utf8'), /temporary-jwt/)
  })
}

test('Tripo：面板和 --dry 只查状态，不领取也不把当天记成已签', async t => {
  const { env, provider, runner } = await fresh(t)
  await saveTripoAccount(cn, env)
  const calls = mockCalls(t, login, pending, login, done, login, { status: {} })
  const p = await provider.panel()
  assert.equal(p.claimable, true)
  assert.equal(p.today.points, null)
  assert.equal((await runner.run('tripo', { dryRun: true })).outcome, 'dry-run')
  assert.equal((await runner.run('tripo', { dryRun: true })).outcome, 'dry-run')
  assert.equal(calls.length, 6)
  assert.ok(calls.every(c => !c.headers.get('X-Micro-Method')?.endsWith('/Checkin')))
  assert.ok(!providerDoneToday(await loadState(env), 'tripo'))
})

test('Tripo：按回执领取连签奖励，处理抢先签到、月上限和缺失金额', async t => {
  const { provider } = await fresh(t)
  mockCalls(t, login, { status: {} }, { ...reward, rewardCredits: 150 },
    login, pending, { result: 'CHECKIN_RESULT_ALREADY_CHECKED' },
    login, pending, { result: 'CHECKIN_RESULT_MONTH_LIMIT_REACHED' },
    login, pending, { ...reward, rewardCredits: undefined })
  assert.equal((await provider.runOne(cn)).points, 150)
  assert.equal((await provider.runOne(cn)).outcome, 'already_claimed')
  const limited = await provider.runOne(cn)
  assert.equal(limited.outcome, 'no_task')
  assert.equal(limited.panel.claimable, false)
  assert.equal((await provider.runOne(cn)).points, 0)
})

test('Tripo：异常状态不发起领取，错误码或矛盾回执不能记为到账', async t => {
  const { provider } = await fresh(t)
  const invalid = [null, {}, { status: [] }, { status: { checkedToday: 'false' } }, { ...pending, code: 13 }, { ...pending, error: {} }]
  const invalidClaims = [{}, { ...reward, status: pending.status }, { ...reward, result: 'unknown' }, { ...reward, error: { code: 13 } }, { code: 0, data: { ...reward, code: 13 } }]
  const calls = mockCalls(t, ...invalid.flatMap(item => [login, item]), ...invalidClaims.flatMap(item => [login, pending, item]))
  for (const _ of invalid) assert.equal((await provider.runOne(cn)).outcome, 'failed')
  assert.equal(calls.length, invalid.length * 2)
  for (const _ of invalidClaims) assert.equal((await provider.runOne(cn)).outcome, 'failed')
})

test('Tripo：登录过期需用户处理，网络错误不会泄露响应、Cookie 或 JWT', async t => {
  const { env, runner } = await fresh(t)
  await saveTripoAccount(global, env)
  mockCalls(t, new Response(global.session, { status: 401 }), login, { error: { code: 1002, message: login.data.jwt } },
    new Error(global.session), login, new Response(login.data.jwt, { status: 503 }))
  for (const outcome of ['needs_login', 'needs_login', 'failed', 'failed']) {
    const r = await runner.run('tripo')
    assert.equal(r.outcome, outcome)
    assert.doesNotMatch(JSON.stringify([r, await loadState(env)]), /mock-/)
  }
})

test('Tripo：多账号逐个签，单个失败不影响其他账号，过期可单独更新', async t => {
  const { env, runner } = await fresh(t)
  const first = await saveTripoAccount(cn, env)
  const second = await saveTripoAccount(global, env)
  assert.deepEqual(await saveTripoAccount(global, env), second)
  const calls = mockCalls(t, login, pending, reward, new Error('offline'), login, done, login, pending, reward, login, done, login, done)
  const r = await runner.run('tripo')
  assert.equal(r.points, 50)
  assert.deepEqual(r.perAccount.map(a => a.outcome), ['claimed', 'failed'])
  assert.deepEqual(pendingAccounts(await loadState(env), 'tripo').map(a => a.key), [`m:${second.id}`])
  await saveTripoAccount({ ...second, region: 'global', session: 'fresh' }, env)
  const list = await listAccounts('tripo', env)
  assert.deepEqual(list.map(a => a.id), [first.id, second.id])
  assert.equal(list[1].name, '小号')
  assert.equal(list[0].session, cn.session)
  assert.equal((await runner.run('tripo')).perAccount[1].outcome, 'claimed')
  assert.equal(calls.at(-3).headers.get('cookie'), 'ory_kratos_session=fresh')
  assert.equal((await loadState(env)).providers.tripo.totalPoints, 100)
  assert.equal((await runner.run('tripo')).outcome, 'already_claimed')
  const state = await loadState(env)
  assert.equal(state.providers.tripo.totalPoints, 100)
  assert.ok(providerDoneToday(state, 'tripo'))
})

test('Tripo：面板 API 校验站点和凭据，查询只返回脱敏字段，支持删除', async t => {
  const { env, runner } = await fresh(t)
  const srv = createServer(createHandler({ prefix: '', pkgRoot: process.cwd(), runner, env }))
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => srv.close())
  const url = `http://127.0.0.1:${srv.address().port}/accounts?provider=tripo`
  const request = (entry, suffix = '', method = 'POST') => fetch(url + suffix, {
    method, headers: { 'content-type': 'application/json', 'x-dsh-checkin-all': '1' }, body: JSON.stringify({ entry }),
  }).then(r => r.json())
  for (const invalid of [{ ...cn, region: 'other' }, { ...cn, session: 'tsk_test' }, { ...cn, session: 'a=b; c=d' }, { ...cn, session: 'a\r\nb' }]) {
    assert.equal((await request(invalid)).ok, false)
  }
  assert.equal((await listAccounts('tripo', env)).length, 0)
  const added = await request({ ...cn, session: `ory_kratos_session=${cn.session}`, token: 'unwanted' })
  assert.ok(added.ok)
  const raw = await (await fetch(url)).text()
  assert.doesNotMatch(raw, /mock-cn-session|unwanted/)
  assert.equal(JSON.parse(raw).accounts[0].region, 'cn')
  assert.equal((await listAccounts('tripo', env))[0].session, cn.session)
  assert.doesNotMatch(await readFile(secretsPath(env), 'utf8'), /unwanted/)
  if (process.platform !== 'win32') assert.equal((await stat(secretsPath(env))).mode & 0o777, 0o600)
  assert.ok((await request({}, `&id=${added.id}`, 'DELETE')).ok)
  assert.equal((await listAccounts('tripo', env)).length, 0)
})

test('Tripo：命令行支持从标准输入读取凭据，必须明确站点', async t => {
  const { env } = await fresh(t)
  const set = (...args) => spawnSync(process.execPath, ['bin/dsh-checkin-all.js', 'set', 'tripo', '--stdin', ...args],
    { encoding: 'utf8', env: { ...process.env, ...env }, input: global.session + '\n' })
  assert.notEqual(set().status, 0)
  const r = set('--region', 'global', '--name', '国际')
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stdout + r.stderr, /mock-global-session/)
  const [a] = await listAccounts('tripo', env)
  assert.equal(a.region, 'global')
  assert.equal(a.session, global.session)
  assert.equal(a.name, '国际')
})
