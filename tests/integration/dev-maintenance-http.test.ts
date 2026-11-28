import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it } from 'vitest'
import { readSessionUser } from '../../src/server/accounts/session-request'
import type { DevMaintenanceDependencies } from '../../src/server/dev-maintenance-dependencies'
import { createDevMaintenanceRoutes } from '../../src/server/routes/dev-maintenance'

import { createD1DevEmailQueryStore, createPostgresDevEmailQueryStore } from '../../src/server/platform/database/dev-email-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createD1BillingQueryStore, createPostgresBillingQueryStore } from '../../src/server/platform/database/billing-query-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const endpoints = ['subscription-grants', 'sweep', 'expire-credits', 'emails', 'takedown-reminders', 'dead-letter', 'mock-finish', 'reconcile-sweep', 'health-check', 'backup']
/** 门禁/读取专项：未覆盖动作明确抛错，不冒完整native维护装配。 */
async function setup(backend: BusinessBackend, production = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await sessions.create({ id: await sha256Hex('owner'), userId: 'owner', expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  const outbox = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  await outbox.enqueue({ rows: [{ id: 'email1', dedupeKey: 'contact:100%_literal', template: 'admin_contact', toEmail: 'owner@example.com', userId: 'owner', locale: 'zh', params: '{"message":"actual"}' }], configured: false, now: '2026' })
  const boundaryError = new Error('Action outside this HTTP contract')
  const unavailable = async () => { throw boundaryError }
  const deps: DevMaintenanceDependencies = {
    billing: h.d1 ? createD1BillingQueryStore(h.d1) : createPostgresBillingQueryStore(h.pool!),
    emails: h.d1 ? createD1DevEmailQueryStore(h.d1) : createPostgresDevEmailQueryStore(h.pool!),
    grantSubscriptions: unavailable, sweepMedia: unavailable, expireCredits: unavailable,
    remindTakedown: unavailable, failOwnedGeneration: unavailable, finishOwnedMock: unavailable,
    reconcile: unavailable, health: unavailable, backup: unavailable,
  }
  const ips = new WeakMap<Request, string | null>()
  let caught: unknown
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' }, (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('user', await readSessionUser(c.req.raw, { sessions, cookieName: 'sid' }))
    Object.defineProperty(c, 'env', { get() { throw new Error('native maintenance must not read Env') } })
    await next()
  })
  host.route('/', createDevMaintenanceRoutes<AppContext>(deps, { production, trustedClientIp: request => ips.get(request) ?? null }))
  const request = (endpoint: string, options: { ip?: string | null; user?: string; body?: unknown; headers?: Record<string, string>; origin?: string } = {}) => {
    const request = new Request(`${options.origin ?? 'http://localhost'}/${endpoint}`, { method: endpoint.startsWith('emails') ? 'GET' : 'POST', headers: { cookie: `sid=${options.user ?? 'owner'}`, 'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.1', ...options.headers }, body: endpoint.startsWith('emails') ? undefined : JSON.stringify(options.body ?? {}) })
    ips.set(request, options.ip === undefined ? '127.0.0.1' : options.ip)
    return host.request(request)
  }
  return { ...h, request, boundaryError, caught: () => caught }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}维护factory门禁与真实发件箱`, () => {
  it('十端点均先拒绝可信非本机、代理及非本机Host，不能被伪CF绕过', async () => {
    const h = await setup(backend)
    try {
      for (const endpoint of endpoints) {
        expect((await h.request(endpoint, { ip: '203.0.113.8', user: '' })).status).toBe(404)
        expect((await h.request(endpoint, { headers: { 'x-forwarded-for': '127.0.0.1' } })).status).toBe(404)
        expect((await h.request(endpoint, { headers: { forwarded: 'for=127.0.0.1' } })).status).toBe(404)
        expect((await h.request(endpoint, { origin: 'https://public.example' })).status).toBe(404)
      }
      expect(await h.database.query('SELECT status FROM email_outbox')).toEqual([{ status: 'skipped' }])
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
  it('production十端点404，明确能力仍不可访问', async () => {
    const h = await setup(backend, true)
    try { for (const endpoint of endpoints) expect((await h.request(endpoint)).status).toBe(404) }
    finally { await h.close() }
  })
  it('同router可信来源逐请求变化，真实12列读取/过滤/JSON协议保持', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('emails?to=OWNER%40EXAMPLE.COM&ref=100%25_literal')).status).toBe(200)
      const response = await h.request('emails?ref=100%25_literal', { ip: null, user: '' })
      expect(await response.json()).toEqual({ emails: [{ id: 'email1', dedupe_key: 'contact:100%_literal', template: 'admin_contact', to_email: 'owner@example.com', user_id: 'owner', locale: 'zh', params: { message: 'actual' }, subject: null, status: 'skipped', attempts: 0, provider_message_id: null, last_error: 'email_not_configured' }] })
      expect((await h.request('emails?ref=100%25_literal', { ip: '203.0.113.8' })).status).toBe(404)
      expect(await (await h.request('emails?ref=absent')).json()).toEqual({ emails: [] })
      expect((await h.request('emails')).status).toBe(400)
    } finally { await h.close() }
  })
  it('持久参数坏JSON是协议故障，不能伪装空发件箱', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE email_outbox SET params='{' WHERE id='email1'")
      expect((await h.request('emails?ref=contact')).status).toBe(500)
      expect(h.caught()).toBeInstanceOf(SyntaxError)
      expect((h.caught() as Error).stack).toContain('JSON.parse')
    } finally { await h.close() }
  })
  it('输入及身份拒绝不执行未覆盖动作，未知动作能力原Error保留', async () => {
    const h = await setup(backend)
    try {
      for (const endpoint of ['subscription-grants', 'sweep', 'expire-credits', 'reconcile-sweep']) {
        expect((await h.request(endpoint, { user: '' })).status).toBe(401)
        expect((await h.request(endpoint, { body: { days: -1, minutes: -1 } })).status).toBe(400)
      }
      expect((await h.request('mock-finish', { body: { polls: 6 } })).status).toBe(400)
      expect((await h.request('takedown-reminders', { body: { hours: 1 } })).status).toBe(400)
      expect((await h.request('health-check', { body: { since: 'invalid' } })).status).toBe(400)
      expect((await h.request('backup')).status).toBe(500)
      expect(h.caught()).toBe(h.boundaryError); expect((h.caught() as Error).stack).toBe(h.boundaryError.stack)
    } finally { await h.close() }
  })
})
