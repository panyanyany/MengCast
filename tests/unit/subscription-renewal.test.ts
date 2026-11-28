import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processWorkersPaymentEvent as processPaymentEvent } from '#/server/platform/workers-payment-events'
import type { PaidEvent } from '#/server/payments/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const start = '2026-10-01T00:00:00.000Z'
const renewalStart = '2026-11-01T00:00:00.000Z'
const renewalEnd = '2026-12-01T00:00:00.000Z'

describe('订阅续费公开入账入口', () => {
  let db: DatabaseSync
  let env: Env
  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db)
    // 保留真实业务通知，邮件 binding 本地隔离；任何意外网络调用立即失败。
    vi.stubGlobal('fetch', () => { throw new Error('unexpected external request') })
    env = { DB: d1Shim(db), KV: kvShim(), SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test',
      EMAIL: { send: async () => ({ messageId: 'local-mail' }) } } as unknown as Env
    db.prepare("INSERT INTO users (id, email, credits, status, created_at) VALUES ('buyer', 'buyer@example.test', 0, 'active', ?)").run(start)
  })
  afterEach(() => { db.close(); vi.unstubAllGlobals() })

  // 首付快照与当前套餐不同，续费必须继续使用锁定的金额和月积分。
  async function seed(interval: 'month' | 'year' = 'month') {
    db.prepare(`INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
      VALUES ('ord_start', 'buyer', 'stripe', ?, 17, 1234, 'USD', 'pending', ?, ?)`).run(interval === 'month' ? 'monthly' : 'yearly', start, start)
    await process(event({ eventId: 'evt_start', orderId: 'ord_start', providerPaymentId: 'pay_start', subscription: {
      providerSubscriptionId: 'remote_sub', periodStart: start,
      periodEnd: interval === 'month' ? renewalStart : '2027-10-01T00:00:00.000Z',
    } }))
  }
  function event(patch: Partial<PaidEvent> = {}): PaidEvent {
    return { kind: 'paid', eventId: 'evt_renew', eventType: 'payment.paid', orderId: null,
      providerOrderId: 'remote_order', providerPaymentId: 'pay_renew', productId: null,
      paidAmount: '12.34', paidCurrency: 'USD', paidAmountCents: 1234,
      subscription: { providerSubscriptionId: 'remote_sub', periodStart: renewalStart, periodEnd: renewalEnd }, ...patch }
  }
  const process = (paid: PaidEvent) => processPaymentEvent(env, 'stripe', paid, '{}')

  it('SQLite并发和重放仅产生一笔续费订单及批次，锁价并恢复逾期状态', async () => {
    await seed()
    db.exec("UPDATE subscriptions SET status = 'past_due', cancel_at_period_end = 1")
    const results = await Promise.all([process(event()), process(event({ eventId: 'evt_concurrent' }))])
    expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'processed'])
    expect((await process(event())).status).toBe('duplicate')
    expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 2 })
    expect(db.prepare("SELECT credits, amount_cents, status FROM orders WHERE provider_payment_id = 'pay_renew'").get())
      .toEqual({ credits: 17, amount_cents: 1234, status: 'paid' })
    expect(db.prepare('SELECT amount, expires_at FROM credit_grants ORDER BY expires_at').all())
      .toEqual([{ amount: 17, expires_at: renewalStart }, { amount: 17, expires_at: renewalEnd }])
    expect(db.prepare('SELECT status, cancel_at_period_end, grants_done, next_grant_at FROM subscriptions').get())
      .toEqual({ status: 'active', cancel_at_period_end: 0, grants_done: 1, next_grant_at: null })
    expect(db.prepare(`SELECT credits AS balance, (SELECT SUM(remaining) FROM credit_grants) AS grants,
      (SELECT SUM(delta) FROM credit_ledger) AS ledger FROM users`).get()).toEqual({ balance: 34, grants: 34, ledger: 34 })
  })

  it('少付保留待核对订单，不发续费积分也不推进周期', async () => {
    await seed()
    expect((await process(event({ paidAmountCents: 1233 }))).status).toBe('mismatch')
    expect(db.prepare("SELECT status FROM orders WHERE provider_payment_id = 'pay_renew'").get()).toEqual({ status: 'pending' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM credit_grants').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT current_order_id, current_period_end FROM subscriptions').get())
      .toEqual({ current_order_id: 'ord_start', current_period_end: renewalStart })
  })

  it('年付续费仅发首月积分，其余月份等待补发', async () => {
    await seed('year')
    expect((await process(event({ subscription: { providerSubscriptionId: 'remote_sub',
      periodStart: '2027-10-01T00:00:00.000Z', periodEnd: '2028-10-01T00:00:00.000Z' } }))).status).toBe('processed')
    expect(db.prepare('SELECT amount, expires_at FROM credit_grants ORDER BY expires_at').all())
      .toEqual([{ amount: 17, expires_at: renewalStart }, { amount: 17, expires_at: '2027-11-01T00:00:00.000Z' }])
    expect(db.prepare('SELECT grants_done, next_grant_at FROM subscriptions').get())
      .toEqual({ grants_done: 1, next_grant_at: '2027-11-01T00:00:00.000Z' })
  })
})
