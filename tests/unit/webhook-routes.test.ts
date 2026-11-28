import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from '#/server/app'
import { jobToken } from '#/server/media'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const KEY = Buffer.from('webhook-http-test-secret-0123456789')
const ORIGIN = 'http://localhost'
describe('支付与视频回调 HTTP 入口', () => {
  let sqlite: DatabaseSync
  let env: Env
  const messages: unknown[] = []
  // 使用真实签名穿过公共中间件，无 Origin、会话或自有模块替身。
  const post = (provider: string, body = '{}', headers: Record<string, string> = {}) =>
    app.request(`${ORIGIN}/api/webhooks/${provider}`, { method: 'POST', body, headers }, env)
  const dodo = (id = 'msg_paid') => {
    const body = JSON.stringify({ type: 'payment.succeeded', data: {
      payment_id: 'pay_1', total_amount: 990, currency: 'USD', metadata: { orderId: 'ord_1' },
    } })
    const timestamp = String(Math.floor(Date.now() / 1000))
    return post('dodo', body, { 'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${createHmac('sha256', KEY).update(`${id}.${timestamp}.${body}`).digest('base64')}` })
  }
  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    messages.length = 0
    env = { DB: d1Shim(sqlite), KV: kvShim(), SITE_URL: ORIGIN, APP_ENV: 'development',
      DODO_WEBHOOK_SECRET: `whsec_${KEY.toString('base64')}`, STRIPE_WEBHOOK_SECRET: 'stripe-http-secret',
      STRIPE_ENVIRONMENT: 'test', WAFFO_ENVIRONMENT: 'test', SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      VIDEO_QUEUE: { send: async (message: unknown) => { messages.push(message) } },
    } as unknown as Env
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('禁止测试发起外部请求') }))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { sqlite.close(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it.each(['waffo', 'dodo', 'stripe'])('%s 无效签名返回 401，未写入事件', async (provider) => {
    const response = await post(provider)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'invalid_webhook' })
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM payment_events').get()).toEqual({ n: 0 })
  })

  it('有效重复回调只入账一次，另一个事件号也不能重复加积分', async () => {
    sqlite.exec(`INSERT INTO users (id, email, created_at) VALUES ('u1', 'paid@example.com', '2026-01-01');
      INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, created_at, updated_at)
      VALUES ('ord_1', 'u1', 'dodo', 'starter', 100, 990, 'USD', '2026-01-01', '2026-01-01')`)
    const first = await dodo()
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ received: true, status: 'processed', orderId: 'ord_1' })
    for (const id of ['msg_paid', 'msg_other']) {
      const repeated = await dodo(id)
      expect(repeated.status).toBe(200)
      expect(await repeated.json()).toMatchObject({ received: true, status: 'duplicate' })
    }
    expect(sqlite.prepare('SELECT status FROM orders').get()).toEqual({ status: 'paid' })
    expect(sqlite.prepare('SELECT credits FROM users').get()).toEqual({ credits: 100 })
    expect(sqlite.prepare('SELECT SUM(delta) AS credits, COUNT(*) AS n FROM credit_ledger').get()).toEqual({ credits: 100, n: 1 })
    expect(sqlite.prepare('SELECT SUM(remaining) AS credits FROM credit_grants').get()).toEqual({ credits: 100 })
  })

  it('未知数据库异常保持 500，记录原始堆栈，不伪装成验签错误', async () => {
    sqlite.exec('DROP TABLE payment_events')
    const response = await dodo()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'internal_error' })
    expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('payment_events'), stack: expect.any(String) }))
  })

  it.each(['fal', 'yir', 'nanoapi'])('%s 校验任务 token 后仅发送轮询信号', async (provider) => {
    expect((await post(provider, '{}')).status).toBe(401)
    expect(messages).toEqual([])
    const token = await jobToken(env, 'gen_1')
    const response = await post(`${provider}?gen=gen_1&token=${encodeURIComponent(token)}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ received: true })
    expect(messages).toEqual([{ kind: 'poll', generationId: 'gen_1' }])
  })
})
