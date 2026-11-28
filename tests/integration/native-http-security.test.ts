import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { createAdminRoutes } from '../../src/server/admin'

import { readSessionUser } from '../../src/server/accounts/session-request'
import { installHttpSecurity } from '../../src/server/http-application'
import { processPaymentEvent } from '../../src/server/orders'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createSessionRoutes } from '../../src/server/routes/session'
import { createWebhookRoutes } from '../../src/server/routes/webhooks'
import { DEFAULT_SETTINGS } from '../../src/server/settings'
import type { AppContext } from '../../src/server/types'
import { sha256Hex } from '../../src/server/util'
import { setupAdminComposition } from './admin-composition-fixture'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const api = 'https://api.example.test', website = 'https://www.example.test'
afterEach(() => vi.restoreAllMocks())
/** 只验证共用安全边界，挂真实/me、完整admin与webhook，不冒充完整native主应用。 */
async function setup() {
  const h = await setupAdminComposition('postgres')
  try {
    const host = new Hono<AppContext>(), origins = [api, website]
    let original: unknown
    installHttpSecurity(host, { trustedOrigins: origins, readSession: async request => {
      try { return await readSessionUser(request, { sessions: h.sessions, cookieName: 'sid' }) }
      catch (error) { original = error; throw error }
    } })
    host.use('*', async (c, next) => {
      Object.defineProperty(c, 'env', { get() { throw new Error('Native security must not read Env') } })
      await next()
    })
    host.route('/', createSessionRoutes({ loadSettings: async () => DEFAULT_SETTINGS,
      config: { googleClientId: null, devLogin: false, paymentProvider: 'mock', turnstileSiteKey: null } }))
    host.route('/api/admin', createAdminRoutes<AppContext>(h.deps))
    const payment = { store: createPaymentStore({ backend: 'postgres', pool: h.pool! }),
      siteDomain: 'example.test', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => {} }
    host.route('/api/webhooks', createWebhookRoutes<AppContext>({ fulfill: (provider, event, raw) => processPaymentEvent(payment, provider, event, raw),
      waffoEnvironment: 'test', dodoWebhookSecret: undefined, stripeWebhookSecret: undefined, stripeEnvironment: 'test', stripeApi: { STRIPE_SECRET_KEY: undefined },
      expectedJobToken: async id => `trusted:${id}`, enqueuePoll: async () => { throw new Error('Unexpected unverified enqueue') } }))
    const request = (path: string, user = 'admin', origin: string | null = api, base = api, method = 'POST') =>
      host.request(`${base}${path}`, { method, headers: { ...(origin ? { origin } : {}), cookie: user ? `sid=${user}` : '',
        'content-type': 'application/json', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' }, body: method === 'POST' ? '{"status":"closed"}' : undefined })
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      contact_messages: await h.database.query<Record<string, unknown>>('SELECT * FROM contact_messages ORDER BY id'),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { ...h, host, request, snapshot, origins, original: () => original }
  } catch (error) { await h.close(); throw error }
}

it('native PG安全边界：同宿主真实session逐请求读取，匿名和普通用户无管理员写权限', async () => {
  const h = await setup()
  try {
    const before = await h.snapshot()
    expect(await (await h.request('/api/me', 'admin', null, api, 'GET')).json()).toMatchObject({ user: { id: 'admin', role: 'admin' } })
    expect(await (await h.request('/api/me', 'member', null, api, 'GET')).json()).toMatchObject({ user: { id: 'member', role: 'user' } })
    expect(await (await h.request('/api/me', '', null, api, 'GET')).json()).toMatchObject({ user: null })
    for (const [user, status] of [['', 401], ['member', 403]] as const) {
      expect((await h.request('/api/admin/messages/message/status', user)).status).toBe(status)
    }
    expect(await h.snapshot()).toEqual(before)
    await h.sessions.revoke(await sha256Hex('admin'))
    expect(await (await h.request('/api/me', 'admin', null, api, 'GET')).json()).toMatchObject({ user: null })
    expect((await h.request('/api/admin/messages/message/status')).status).toBe(401)
  } finally { await h.close() }
}, 30000)

it('native PG安全边界：固定可信origin，恶意Host和未知webhook前缀不豁免且全表零写', async () => {
  const h = await setup()
  try {
    const before = await h.snapshot()
    for (const [origin, base] of [[null, api], ['https://evil.example', api], ['https://evil.example', 'https://evil.example']]) {
      expect((await h.request('/api/admin/messages/message/status', 'admin', origin, base!)).status).toBe(403)
    }
    h.origins.push('https://late-added.example')
    expect((await h.request('/api/admin/messages/message/status', 'admin', 'https://late-added.example')).status).toBe(403)
    for (const path of ['/api/webhooks/unknown', '/api/webhooks/fal/ordinary', '/api/webhooks/stripe-extra']) {
      expect((await h.request(path, 'admin', null)).status).toBe(403)
    }
    for (const provider of ['waffo', 'dodo', 'stripe', 'fal', 'yir', 'nanoapi']) {
      expect((await h.request(`/api/webhooks/${provider}`, 'admin', null)).status).toBe(401)
    }
    expect(await h.snapshot()).toEqual(before)
    expect((await h.request('/api/admin/messages/message/status', 'admin', website)).status).toBe(200)
    const after = await h.snapshot()
    expect(after).toEqual({ ...before,
      contact_messages: before.contact_messages.map(row => ({ ...row, status: 'closed' })),
      admin_audit: [expect.objectContaining({ admin_user_id: 'admin', action: 'message.status', target_id: 'message', detail: '{"status":"closed"}' })],
    })
  } finally { await h.close() }
}, 30000)

it('native PG安全边界：真实会话存储故障返回500，保留原Error和stack且不伪匿名', async () => {
  const h = await setup()
  try {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await h.database.execute('DROP TABLE sessions')
    const response = await h.request('/api/me', 'admin', null, api, 'GET')
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    const original = h.original()
    expect(original).toBeInstanceOf(Error)
    expect(log).toHaveBeenCalledWith(original)
    const logged = log.mock.calls.find(call => call[0] === original)?.[0]
    expect(logged).toBe(original)
    expect(logged instanceof Error && logged.stack).toBe(original instanceof Error ? original.stack : undefined)
  } finally { await h.close() }
}, 30000)

it('原生固定origin启动校验：拒绝路径、凭据、非HTTP及非规范origin', () => {
  for (const origin of ['https://site.test/', 'https://site.test/path', 'https://u:p@site.test', 'file://site.test', 'https://SITE.test', '*']) {
    expect(() => installHttpSecurity(new Hono<AppContext>(), { trustedOrigins: [origin], readSession: async () => null })).toThrow()
  }
})


it('可信网站含凭据CORS准确，外部来源无授权且拒写，错误保留CORS头', async () => {
  const h = await setup()
  try {
    const before = await h.snapshot()
    const response = await h.request('/api/me', 'admin', website, api, 'GET')
    expect(response.headers.get('access-control-allow-origin')).toBe(website)
    expect(response.headers.get('access-control-allow-credentials')).toBe('true')
    expect(response.headers.get('vary')).toContain('Origin')
    expect(await response.json()).toMatchObject({ user: { id: 'admin' } })
    const foreign = await h.request('/api/me', 'admin', 'https://evil.example', api, 'GET')
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    const denied = await h.request('/api/admin/messages/message/status', 'admin', 'https://evil.example')
    expect(denied.status).toBe(403)
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
    expect(await h.snapshot()).toEqual(before)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await h.database.execute('DROP TABLE sessions')
    const failed = await h.request('/api/me', 'admin', website, api, 'GET')
    expect(failed.status).toBe(500)
    expect(failed.headers.get('access-control-allow-origin')).toBe(website)
    expect(await failed.json()).toEqual({ error: 'internal_error' })
    expect(h.original()).toBeInstanceOf(Error)
  } finally { await h.close() }
}, 30000)

it('可信跨域预检仅准固定方法及内容/归因字段，不读取会话存储', async () => {
  const h = await setup()
  try {
    await h.database.execute('DROP TABLE sessions')
    for (const origin of [website, 'https://evil.example']) {
      const response = await h.host.request(`${api}/api/admin/messages/message/status`, { method: 'OPTIONS',
        headers: { origin, cookie: 'sid=admin', 'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-vt-attribution,x-untrusted' } })
      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBe(origin === website ? website : null)
      expect(response.headers.get('access-control-allow-methods')).toBe('GET,HEAD,POST,DELETE')
      expect(response.headers.get('access-control-allow-headers')?.toLowerCase()).toBe('content-type,x-vt-attribution')
    }
    expect(h.original()).toBeUndefined()
  } finally { await h.close() }
}, 30000)
