import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { readSessionUser } from '../../src/server/accounts/session-request'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = '2035-05-01T00:00:00.000Z', token = 'owner+token/='
/** 每个场景独占原生库；HTTP只注入具体SessionStore，没有Env绑定。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES('owner','owner@example.com','old'),('other','other@example.com','old')")
    const observed = observeRecoveryDriver(h)
    const sessions = h.d1 ? createD1SessionStore(observed.native.d1!) : createPostgresSessionStore(observed.native.pool!)
    for (const [raw, userId, expiresAt] of [[token, 'owner', '2099-01-01'], ['other-token', 'other', '2099-01-01'],
      ['boundary', 'owner', now], ['expired', 'owner', '2035-04-30T23:59:59.999Z']] as const) {
      await sessions.create({ id: await sha256Hex(raw), userId, expiresAt, createdAt: now, userAgent: null, ip: null })
    }
    let caught: unknown
    const host = new Hono()
    host.onError((error, c) => { caught = error; return c.json({ error: 'internal_error' }, 500) })
    host.get('/', async c => {
      const user = await readSessionUser(c.req.raw, { sessions, cookieName: c.req.query('secure') ? '__Host-sid' : 'sid', now })
      return user ? c.json({ user: { id: user.id, email: user.email } }) : c.json({ error: 'unauthorized' }, 401)
    })
    const request = (cookie = '', secure = false) => host.request(`http://localhost/${secure ? '?secure=1' : ''}`, { headers: { cookie } })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, sessions, observed, request, snapshot, caught: () => caught }
  } catch (error) { await h.close(); throw error }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}无Env会话HTTP读取`, () => {
  it('有效cookie解码及精确策略查真实hash，公开本人身份且十八表零写', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      const res = await f.request(`unrelated=1; sid=${encodeURIComponent(token)}; tail=2`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ user: { id: 'owner', email: 'owner@example.com' } })
      expect((await f.request(`sid=${encodeURIComponent(token)}`, true)).status).toBe(401)
      expect((await f.request(`__Host-sid=${encodeURIComponent(token)}`)).status).toBe(401)
      const secure = await f.request(`sid=other-token; __Host-sid=${encodeURIComponent(token)}`, true)
      expect(secure.status).toBe(200)
      expect(await secure.json()).toEqual({ user: { id: 'owner', email: 'owner@example.com' } })
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('缺失/空/过期边界/不存在cookie均未登录，缺cookie无需可用会话表', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      for (const cookie of ['', 'sid=', 'sid=boundary', 'sid=expired', 'sid=missing']) {
        const res = await f.request(cookie)
        expect(res.status).toBe(401); expect(await res.json()).toEqual({ error: 'unauthorized' })
      }
      await f.database.execute('ALTER TABLE sessions RENAME TO unavailable_sessions')
      try { expect((await f.request('unrelated=1')).status).toBe(401) }
      finally { await f.database.execute('ALTER TABLE unavailable_sessions RENAME TO sessions') }
      expect(f.observed.errors).toEqual([])
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('同宿主切账号及撤销/禁用/删除即时生效，不保留旧用户快照', async () => {
    const f = await setup(backend)
    try {
      expect((await f.request(`sid=${encodeURIComponent(token)}`)).status).toBe(200)
      expect(await (await f.request('sid=other-token')).json()).toEqual({ user: { id: 'other', email: 'other@example.com' } })
      await f.sessions.revoke(await sha256Hex('other-token'))
      expect((await f.request('sid=other-token')).status).toBe(401)
      for (const status of ['banned', 'deleted']) {
        await f.database.execute(`UPDATE users SET status='${status}' WHERE id='owner'`)
        expect((await f.request(`sid=${encodeURIComponent(token)}`)).status).toBe(401)
      }
    } finally { await f.close() }
  })
  it('真实会话库读取故障保原error及stack，不能当匿名且响应不泄token/hash', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      await f.database.execute('ALTER TABLE sessions RENAME TO unavailable_sessions')
      try {
        const res = await f.request(`sid=${encodeURIComponent(token)}`)
        expect(res.status).toBe(500)
        const text = await res.text()
        expect(text).toBe('{"error":"internal_error"}')
        expect(text).not.toContain(token); expect(text).not.toContain(await sha256Hex(token))
        expect(f.observed.errors).toHaveLength(1)
        const error = f.observed.errors[0]!
        const caught = f.caught()
        expect(caught).toBe(error.error)
        expect(caught instanceof Error ? caught.stack : undefined).toBe(error.stack)
        expect(error.stack).toBeTruthy()
      } finally { await f.database.execute('ALTER TABLE unavailable_sessions RENAME TO sessions') }
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
})
