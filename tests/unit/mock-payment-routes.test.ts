import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { app } from '#/server/app'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const ORIGIN = 'http://localhost'
describe('开发支付入口的环境边界', () => {
  let sqlite: DatabaseSync
  let env: Env
  let kv: ReturnType<typeof kvShim>
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    kv = kvShim()
    env = { DB: d1Shim(sqlite), KV: kv, APP_ENV: 'development', SITE_URL: ORIGIN,
      ADMIN_EMAILS: '', SESSION_SECRET: 'test-session-secret-0123456789abcdef' } as unknown as Env
  })
  afterEach(() => sqlite.close())

  // 通过实际 app 与公共中间件验证；环境检查必须先于身份、请求体解析和业务副作用。
  it.each([
    ['production', ORIGIN, {}], ['staging', ORIGIN, {}],
    ['development', 'https://public.example', {}],
    ['development', ORIGIN, { 'x-forwarded-for': '127.0.0.1' }],
    ['development', ORIGIN, { forwarded: 'for=127.0.0.1' }],
    ['development', ORIGIN, { 'cf-connecting-ip': '203.0.113.1' }],
  ])('拒绝环境 %s、地址 %s、代理头 %j，且不落业务数据', async (mode, origin, headers) => {
    env.APP_ENV = mode
    for (const endpoint of ['complete', 'subscription']) {
      const response = await app.request(`${origin}/api/mock-payments/${endpoint}`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: 'invalid json',
      }, env)
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'not_found' })
    }
    for (const table of ['orders', 'payment_events', 'credit_ledger', 'credit_grants', 'subscriptions']) {
      expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
    }
    expect(kv.store.size).toBe(0)
  })

  it('本机开发入口仍要求身份，不接受匿名支付事件', async () => {
    for (const endpoint of ['complete', 'subscription']) {
      const response = await app.request(`${ORIGIN}/api/mock-payments/${endpoint}`, {
        method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}',
      }, env)
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: 'unauthorized' })
    }
  })
})
