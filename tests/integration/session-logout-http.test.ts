import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createLogoutRoutes } from '../../src/server/routes/auth'

import { readSessionUser } from '../../src/server/accounts/session-request'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import type { AppContext } from '../../src/server/types'
import { sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = '2035-05-01T00:00:00.000Z', token = 'owner+token/='
/** 每个fixture独占数据库；真实cookie撤销无需Env或已认证用户上下文。 */
async function setup(backend: BusinessBackend, secureCookie = false) {
  const h = await createBusinessHarness(backend)
  try {
    await h.database.execute("INSERT INTO users(id,email,created_at) VALUES('owner','owner@example.com','old'),('other','other@example.com','old')")
    const observed = observeRecoveryDriver(h)
    const sessions = h.d1 ? createD1SessionStore(observed.native.d1!) : createPostgresSessionStore(observed.native.pool!)
    const ownerHash = await sha256Hex(token)
    for (const [id, userId] of [[ownerHash, 'owner'], [await sha256Hex('other-token'), 'other']] as const) {
      await sessions.create({ id, userId, expiresAt: '2099-01-01', createdAt: now, userAgent: 'private-agent', ip: 'private-ip' })
    }
    const cookieName = secureCookie ? '__Host-sid' : 'sid'
    let caught: unknown
    const host = new Hono<AppContext>()
    host.onError((error, c) => { caught = error; return c.json({ error: 'internal_error' }, 500) })
    host.route('/api/auth', createLogoutRoutes<AppContext>({ sessions, cookieName, secureCookie }))
    host.get('/whoami', async c => {
      const user = await readSessionUser(c.req.raw, { sessions, cookieName, now })
      return c.json({ id: user?.id ?? null })
    })
    const cookie = `${cookieName}=${encodeURIComponent(token)}`
    const request = (raw = cookie) => host.request('https://localhost/api/auth/logout', { method: 'POST', headers: { cookie: raw } })
    const whoami = (raw = cookie) => host.request('https://localhost/whoami', { headers: { cookie: raw } })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, sessions, observed, ownerHash, cookieName, request, whoami, snapshot, caught: () => caught }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生注销HTTP`, () => {
  it.each([false, true])('cookie策略secure=%s仅撤销指定cookie的真实session，十八表只删本人session', async secure => {
    const f = await setup(backend, secure)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      expect(await (await f.whoami()).json()).toEqual({ id: 'owner' })
      const otherName = secure ? 'sid' : '__Host-sid'
      const res = await f.request(`${otherName}=other-token; ${f.cookieName}=${encodeURIComponent(token)}`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      const cleared = res.headers.get('set-cookie')!
      expect(cleared).toContain(`${f.cookieName}=;`)
      expect(cleared).toMatch(/Max-Age=0/i); expect(cleared).toMatch(/Path=\//i)
      expect(/; Secure(?:;|$)/i.test(cleared)).toBe(secure)
      expect(cleared).not.toContain('Domain=')
      expect(cleared).not.toContain(token); expect(cleared).not.toContain(f.ownerHash)
      expect(await (await f.whoami()).json()).toEqual({ id: null })
      expect(await f.snapshot()).toEqual({ ...before, sessions: before.sessions.filter(row => row.id !== f.ownerHash) })
      expect(await f.sessions.load(await sha256Hex('other-token'), now)).toMatchObject({ id: 'other' })
      const second = await f.request()
      expect(second.status).toBe(200)
      expect(await f.snapshot()).toEqual({ ...before, sessions: before.sessions.filter(row => row.id !== f.ownerHash) })
    } finally { await f.close() }
  })
  it('无cookie/空/未知/错误名称不清他人；无cookie不依赖可用session表', async () => {
    const f = await setup(backend, true)
    try {
      const before = await f.snapshot()
      for (const raw of ['', '__Host-sid=', '__Host-sid=missing', `sid=${encodeURIComponent(token)}`]) {
        const res = await f.request(raw)
        expect(res.status).toBe(200); expect(res.headers.get('set-cookie')).toContain('__Host-sid=;')
      }
      await f.database.execute('ALTER TABLE sessions RENAME TO unavailable_sessions')
      try { expect((await f.request('')).status).toBe(200) }
      finally { await f.database.execute('ALTER TABLE unavailable_sessions RENAME TO sessions') }
      expect(f.observed.errors).toEqual([])
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('已禁用账户仍可撤销自己的cookie，不依赖当前user资格', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      const before = await f.snapshot()
      expect((await f.request()).status).toBe(200)
      expect(await f.snapshot()).toEqual({ ...before, sessions: before.sessions.filter(row => row.id !== f.ownerHash) })
    } finally { await f.close() }
  })
  it('真实DELETE尾CHECK故障保原Error/stack且不清cookie，十八表整退', async () => {
    const f = await setup(backend)
    try {
      await f.database.execute('CREATE TABLE logout_guard(ok INTEGER CONSTRAINT logout_tail_check CHECK(ok=1))')
      if (f.d1) await f.database.execute('CREATE TRIGGER logout_guard AFTER DELETE ON sessions BEGIN INSERT INTO logout_guard VALUES(0); END')
      else {
        await f.database.execute('CREATE FUNCTION logout_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO logout_guard VALUES(0); RETURN OLD; END $$')
        await f.database.execute('CREATE TRIGGER logout_guard AFTER DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION logout_guard()')
      }
      const before = await f.snapshot(), res = await f.request()
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'internal_error' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(f.observed.errors).toHaveLength(1)
      const original = f.observed.errors[0]!, caught = f.caught()
      expect(caught).toBe(original.error)
      expect(caught instanceof Error ? caught.stack : undefined).toBe(original.stack)
      expect(original.stack).toBeTruthy()
      expect(caught instanceof Error ? caught.message : '').toContain('logout_tail_check')
      expect(await f.snapshot()).toEqual(before)
      expect(await (await f.whoami()).json()).toEqual({ id: 'owner' })
    } finally { await f.close() }
  })
})
