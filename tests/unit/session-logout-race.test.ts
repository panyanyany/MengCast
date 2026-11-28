import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { createSessionController } from '#/lib/session-state'
import { installHttpSecurity } from '#/server/http-application'
import { createSessionRoutes } from '#/server/routes/session'
import { createLogoutRoutes } from '#/server/routes/auth'
import { createD1SessionStore } from '#/server/platform/database/d1-session-store'
import { readSessionUser } from '#/server/accounts/session-request'
import { DEFAULT_SETTINGS } from '#/server/settings-schema'
import { sha256Hex } from '#/server/util'
import type { HttpAppContext } from '#/server/http-context'
import { d1Shim, migrate } from './d1-sqlite'

/** 用信号控制路由交错，不用计时器猜测数据库与HTTP响应顺序。 */
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it('真实退出已撤销会话时，在途me旧身份不能保留或恢复登录界面', async () => {
  const sqlite = new DatabaseSync(':memory:')
  const revoking = gate(), allowRevoke = gate(), readingSettings = gate(), allowSettings = gate()
  try {
    migrate(sqlite)
    sqlite.prepare("INSERT INTO users(id,email,created_at) VALUES('alice','alice@example.com','2026-01-01')").run()
    const sessions = createD1SessionStore(d1Shim(sqlite) as unknown as D1Database), token = 'race-session'
    await sessions.create({ id: await sha256Hex(token), userId: 'alice', expiresAt: '2099-01-01',
      createdAt: '2026-01-01', userAgent: null, ip: null })
    let reads = 0
    const host = new Hono<HttpAppContext>()
    installHttpSecurity(host, { trustedOrigins: ['http://localhost'],
      readSession: request => readSessionUser(request, { sessions, cookieName: 'sid' }) })
    host.route('/', createSessionRoutes({ config: { googleClientId: null, devLogin: true,
      paymentProvider: 'mock', turnstileSiteKey: null }, loadSettings: async () => {
      if (++reads === 2) { readingSettings.resolve(); await allowSettings.promise }
      return DEFAULT_SETTINGS
    } }))
    host.route('/api/auth', createLogoutRoutes({ cookieName: 'sid', secureCookie: false,
      sessions: { async revoke(hash) { revoking.resolve(); await allowRevoke.promise; await sessions.revoke(hash) } } }))
    const headers = { cookie: `sid=${token}`, origin: 'http://localhost' }
    const session = createSessionController({
      load: async () => (await host.request('http://localhost/api/me', { headers })).json(),
      logout: async () => {
        const response = await host.request('http://localhost/api/auth/logout', { method: 'POST', headers })
        expect(response.status).toBe(200)
        expect(response.headers.get('set-cookie')).toContain('sid=;')
        return response.json()
      },
    })
    await session.refresh()
    const logout = session.signOut()
    await revoking.promise
    const refresh = session.refresh()
    await readingSettings.promise
    allowRevoke.resolve()
    expect(await logout).toBe('signed-out')
    allowSettings.resolve()
    await refresh
    expect(session.getSnapshot()).toMatchObject({ status: 'anonymous', user: null })
    // 浏览器旧cookie即使被重发，数据库也不再接受；界面必须与权威结果一致。
    const actual: unknown = await (await host.request('http://localhost/api/me', { headers })).json()
    expect(actual).toMatchObject({ user: null })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  } finally { allowRevoke.resolve(); allowSettings.resolve(); sqlite.close() }
})
