import { createAdminStatsRoutes as workersCreateAdminStatsRoutes } from '../../src/server/platform/workers-admin-stats-routes'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describe, expect, it, vi } from 'vitest'
import { loadSessionUser } from '../../src/server/platform/workers-auth'
import { createAdminStatsRoutes } from '../../src/server/admin-routes/stats'

import { createD1AdminStatsStore, createPostgresAdminStatsStore } from '../../src/server/platform/database/admin-stats-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1SignupStore } from '../../src/server/platform/database/d1-signup-store'
import { createPostgresSignupStore } from '../../src/server/platform/database/postgres-signup-store'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { getSettings } from '../../src/server/settings'
import { configIssues } from '../../src/server/runtime-config'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const origin = 'http://localhost'
/** 宿主响应只在测试边界声明结构；业务断言继续核对实际JSON。 */
const json = async (response: Response) => await response.json() as Record<string, unknown>
/** 真正会话、原生设置版本缓存和统计存储；PG宿主不提供任何D1绑定。 */
async function setup(backend: BusinessBackend, defaults = false) {
  const h = await createBusinessHarness(backend)
  const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
  const signup = h.d1 ? createD1SignupStore(h.d1) : createPostgresSignupStore(h.pool!)
  for (const [id, role] of [['admin', 'admin'], ['member', 'user']]) {
    await h.database.execute(`INSERT INTO users(id,email,role,created_at) VALUES ('${id}','${id}@example.com','${role}','2020')`)
    await sessions.create({ id: await sha256Hex(id!), userId: id!, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
  }
  const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
  await transactions.execute({ accountIds: ['member'], steps: [{ kind: 'ledger', entry: {
    userId: 'member', delta: 17, reason: 'admin_adjust', idempotencyKey: 'fixture:stats-http',
  } }] })
  const store = h.d1 ? createD1AdminStatsStore(h.d1) : createPostgresAdminStatsStore(h.pool!)
  const settings = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
  const save = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
  const cache = { get: (key: string) => h.kv.get(key), put: (key: string, value: string) => h.kv.put(key, value), delete: (key: string) => h.kv.delete(key) }
  let caught: unknown, original: unknown, capabilities = 0
  const host = new Hono<AppContext>()
  host.onError((error, c) => { caught = error; return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
    (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode) })
  host.use('*', async (c, next) => {
    c.set('authentication', { sessions, signup, adminEmails: [], readLoginSettings: async () => ({ signupBonusCredits: 0, signupBonusValidDays: 0, referralRewardCredits: 0 }) })
    c.set('user', await loadSessionUser(c)); await next()
  })
  // 外部配置摘要采用真实规则和显式边界fixture，不代表VPS环境已完成装配。
  const summary = (provider: string) => configIssues({ APP_ENV: 'production', PAYMENT_PROVIDER: provider } as Env, provider)
  host.route('/admin', defaults ? workersCreateAdminStatsRoutes() : createAdminStatsRoutes<AppContext>({
    store: { async readStats(window) { capabilities++; try { return await store.readStats(window) } catch (error) { original = error; throw error } } },
    async readSettings() { capabilities++; try { return await getSettings({ store: settings, cache }) } catch (error) { original = error; throw error } },
    configSummary(provider) { capabilities++; return summary(provider) },
  }))
  const request = (user = 'admin') => host.request(`${origin}/admin/stats`, { headers: { cookie: user ? `${defaults ? '__Host-sid' : 'sid'}=${user}` : '' } },
    (defaults ? { APP_ENV: 'production', DB: h.d1, KV: h.kv, PAYMENT_PROVIDER: 'mock' } : {}) as unknown as Env)
  return { ...h, request, save, summary, transactions, capabilities: () => capabilities, caught: () => caught, original: () => original }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生统计HTTP`, () => {
  it('匿名401和普通用户403先于所有统计、设置与配置能力', async () => {
    const h = await setup(backend)
    try {
      expect((await h.request('')).status).toBe(401); expect((await h.request('member')).status).toBe(403)
      expect(h.capabilities()).toBe(0)
      await h.database.execute('ALTER TABLE settings_state RENAME TO unavailable_settings_state')
      expect((await h.request('member')).status).toBe(403)
    } finally { await h.close() }
  })
  it('完整响应沿用数据库事实和配置问题形状，无环境或秘密值', async () => {
    const h = await setup(backend)
    try {
      const response = await h.request()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ users: 2, newUsers7d: 0, revenue: [], revenue30d: [], generations: [], outstandingCredits: 17,
        openMessages: 0, failedPaymentEvents: 0, openTakedowns: 0, overdueTakedowns: 0, failedEmails: 0,
        generationCost30d: { videos: 0, costCents: 0, creditsUsed: 0 }, revenuePerCreditCents: null, config: h.summary('') })
    } finally { await h.close() }
  })
  it('同一now派生7d和30d边界，边界内生成成本与实际扣费可见', async () => {
    const h = await setup(backend)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-27T00:00:00.000Z'))
    try {
      await h.database.execute("UPDATE users SET created_at='2026-10-20T00:00:00.000Z' WHERE id='member'")
      await h.database.execute("UPDATE users SET created_at='2026-10-19T23:59:59.999Z' WHERE id='admin'")
      await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,provider_cost_cents,completed_at,created_at,updated_at)
        VALUES ('boundary','member','default','short',5,3,'upload','mock','succeeded',5,'2026-09-27T00:00:00.000Z','2020','2020')`)
      await h.transactions.execute({ accountIds: ['member'], steps: [{ kind: 'ledger', entry: {
        userId: 'member', delta: -3, reason: 'generation', refId: 'boundary', idempotencyKey: 'generation:boundary',
      } }] })
      expect(await (await h.request()).json()).toMatchObject({ newUsers7d: 1, outstandingCredits: 14,
        generations: [{ status: 'succeeded', n: 1 }], generationCost30d: { videos: 1, costCents: 5, creditsUsed: 3 } })
    } finally { clock.mockRestore(); await h.close() }
  })
  it('真实save增加revision，已填旧缓存后下次请求按新provider检查配置', async () => {
    const h = await setup(backend)
    try {
      await h.save.save({ adminId: 'admin', patch: { paymentProvider: 'dodo' }, now: '2026' })
      expect((await json(await h.request())).config).toEqual(h.summary('dodo'))
      await h.save.save({ adminId: 'admin', patch: { paymentProvider: 'stripe' }, now: '2027' })
      const response = await h.request()
      expect(response.status).toBe(200)
      expect((await json(response)).config).toEqual(h.summary('stripe'))
      expect(h.summary('stripe')).not.toEqual(h.summary('dodo'))
    } finally { await h.close() }
  })
  for (const fault of ['json', 'settings', 'stats']) it(`${fault}故障500保留原对象堆栈，不返回默认配置或空统计`, async () => {
    const h = await setup(backend)
    try {
      if (fault === 'json') await h.database.execute("INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('paymentProvider','{broken','2026','admin')")
      if (fault === 'settings') await h.database.execute('ALTER TABLE settings_state RENAME TO unavailable_settings_state')
      if (fault === 'stats') await h.database.execute('ALTER TABLE users RENAME COLUMN credits TO unavailable_credits')
      const response = await h.request()
      expect(response.status).toBe(500); expect(await response.json()).toEqual({ error: 'internal_error' })
      expect(h.caught()).toBeInstanceOf(Error); expect(h.caught()).toBe(h.original()); expect((h.original() as Error).stack).toBeTruthy()
      if (fault === 'json') expect((h.original() as Error).message).toContain('paymentProvider')
    } finally { await h.close() }
  })
})
it('默认Workers逐请求读取D1设置和配置摘要，保留现有挂载兼容', async () => {
  const h = await setup('d1', true)
  try {
    expect((await json(await h.request())).outstandingCredits).toBe(17)
    await h.save.save({ adminId: 'admin', patch: { paymentProvider: 'stripe' }, now: '2027' })
    const response = await h.request()
    expect(response.status).toBe(200)
    expect((await json(response)).config).toEqual(configIssues({ APP_ENV: 'production', DB: h.d1, KV: h.kv, PAYMENT_PROVIDER: 'mock' } as unknown as Env, 'stripe'))
  } finally { await h.close() }
})
