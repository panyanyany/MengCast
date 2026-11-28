import { Hono } from 'hono'
import { parse } from 'hono/utils/cookie'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startSession, upsertUser, type SessionIssuanceDependencies } from '../../src/server/auth'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = '2035-05-01T00:00:00.000Z', expires = '2035-05-31T00:00:00.000Z'
afterEach(() => vi.useRealTimers())
/** 原生注册建立真实用户及赠送；签发只执行现startSession，不复写账户或财务SQL。 */
async function setup(backend: BusinessBackend, secureCookie = false) {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const h = await createBusinessHarness(backend)
  try {
    const user = await upsertUser({ store: h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!),
      signupBonusCredits: 7, signupBonusValidDays: 2, adminEmails: [], sessionSecret: 'isolated-signup-secret' }, {
      email: 'owner@example.com', name: '本人', picture: null, googleSub: 'fixture-google-id', country: null, locale: 'zh',
    })
    const observed = observeRecoveryDriver(h)
    // PG创建走专用client事务；必须观测真实connect后的query，pool.query代理不足以证明原错。
    const pool = observed.native.pool ? new Proxy(observed.native.pool, { get(target, key) {
      if (key !== 'connect') return Reflect.get(target, key, target)
      return async () => {
        const client = await target.connect()
        return new Proxy(client, { get(db, method) {
          const value = Reflect.get(db, method, db)
          if (method !== 'query') return typeof value === 'function' ? value.bind(db) : value
          return async (...args: unknown[]) => {
            try { return await Reflect.apply(value, db, args) }
            catch (error) { observed.errors.push({ method: 'query', error, stack: error instanceof Error ? error.stack : undefined }); throw error }
          }
        } })
      }
    } }) : undefined
    const sessions = h.d1 ? createD1SessionStore(observed.native.d1!) : createPostgresSessionStore(pool!)
    const policy: SessionIssuanceDependencies = { sessions, cookieName: secureCookie ? '__Host-sid' : 'sid', secureCookie, clientIp: null }
    let caught: unknown
    const host = new Hono<AppContext>()
    host.onError((error) => { caught = error; return new Response(JSON.stringify({ error: error instanceof ApiError ? error.code : 'internal_error' }),
      { status: error instanceof ApiError ? error.status : 500 }) })
    host.post('/issue', async c => {
      // 运行时非法配置用反射进入真实函数，不能as绕过类型或模拟数据库错误。
      const override = c.req.query('invalid')
      const userId = c.req.query('missing') ? 'missing-identity' : user.id
      if (override) await Reflect.apply(startSession, undefined, [c, userId,
        { ...policy, cookieName: override === 'insecure' ? '__Host-sid' : override === 'empty' ? '' : override, secureCookie: false }])
      else await startSession(c, userId, policy)
      return c.json({ ok: true })
    })
    host.get('/whoami', async c => c.json({ id: (await readSessionUser(c.req.raw, { sessions, cookieName: policy.cookieName, now }))?.id ?? null }))
    const issue = (invalid = '', missing = false) => host.request(`https://localhost/issue${invalid ? `?invalid=${invalid}` : missing ? '?missing=1' : ''}`, {
      method: 'POST', headers: { 'user-agent': 'a'.repeat(330), 'cf-connecting-ip': 'untrusted-client-ip' },
    })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, user, observed, policy, issue, snapshot, caught: () => caught,
      whoami: (cookie: string) => host.request('https://localhost/whoami', { headers: { cookie } }) }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生会话签发HTTP`, () => {
  it.each([false, true])('secure=%s先持久化再签cookie，十八表仅新增真实hash，复用reader可读取', async secure => {
    const f = await setup(backend, secure)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      const res = await f.issue()
      expect(res.status).toBe(200); expect(await res.json()).toEqual({ ok: true })
      const header = res.headers.get('set-cookie')!
      expect(header).toBeTruthy()
      expect(header).toContain(`${f.policy.cookieName}=`)
      expect(header).toMatch(/HttpOnly/i); expect(header).toMatch(/SameSite=Lax/i); expect(header).toMatch(/Path=\//i)
      expect(header).toContain(`Expires=${new Date(expires).toUTCString()}`)
      expect(/; Secure(?:;|$)/i.test(header)).toBe(secure); expect(header).not.toMatch(/Domain=/i)
      const token = parse(header, f.policy.cookieName)[f.policy.cookieName]!
      expect(token).toMatch(/^[\w-]{43}$/)
      const hash = await sha256Hex(token)
      expect(hash).not.toBe(token)
      expect(await f.snapshot()).toEqual({ ...before, sessions: [{ id: hash, user_id: f.user.id, created_at: now,
        expires_at: expires, user_agent: 'a'.repeat(300), ip: null }] })
      expect(await (await f.whoami(`${f.policy.cookieName}=${token}`)).json()).toEqual({ id: f.user.id })
      const second = await f.issue()
      expect(second.status).toBe(200)
      expect(parse(second.headers.get('set-cookie')!, f.policy.cookieName)[f.policy.cookieName]).not.toBe(token)
      expect(await f.database.query('SELECT * FROM sessions')).toHaveLength(2)
      expect(await f.database.query("SELECT * FROM credit_ledger WHERE reason='signup_bonus'")).toHaveLength(1)
    } finally { await f.close() }
  })
  it.each(['banned', 'deleted', 'missing'] as const)('%s资格真实存储拒绝，不签Cookie且十八表零变化', async status => {
    const f = await setup(backend)
    try {
      const marker = f.d1 ? '?' : '$1'
      // 缺失身份直接传不存在ID，不删除真实注册及赠送，避免FK或财务种子污染。
      if (status !== 'missing') await f.database.execute(`UPDATE users SET status='${status}' WHERE id=${marker}`, [f.user.id])
      const before = await f.snapshot(), res = await f.issue('', status === 'missing')
      expect(res.status).toBe(403); expect(res.headers.get('set-cookie')).toBeNull()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('非法cookieName及Host不安全策略先拒绝，未触持久化或签发', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      for (const invalid of ['unknown', 'insecure', 'empty']) {
        const res = await f.issue(invalid)
        expect(res.status).toBe(500); expect(res.headers.get('set-cookie')).toBeNull()
        const caught = f.caught()
        expect(caught).toBeInstanceOf(Error)
        expect(caught instanceof Error ? caught.message : '').toBe('Invalid session cookie policy')
      }
      expect(f.observed.errors).toEqual([])
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('真实INSERT尾CHECK故障保原Error/stack且无cookie，十八表全部回滚', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE issue_guard(ok INTEGER CONSTRAINT session_issue_tail_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER issue_guard AFTER INSERT ON sessions BEGIN INSERT INTO issue_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION issue_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO issue_guard VALUES(0); RETURN NEW; END $$')
        await f.database.execute('CREATE TRIGGER issue_guard AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION issue_guard()')
      }
      const before = await f.snapshot(), res = await f.issue()
      expect(res.status).toBe(500); expect(await res.json()).toEqual({ error: 'internal_error' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(f.observed.errors).toHaveLength(1)
      const original = f.observed.errors[0]!, caught = f.caught()
      expect(caught).toBe(original.error)
      expect(caught instanceof Error ? caught.stack : undefined).toBe(original.stack)
      expect(original.stack).toBeTruthy()
      expect(caught instanceof Error ? caught.message : '').toContain('session_issue_tail_check')
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
