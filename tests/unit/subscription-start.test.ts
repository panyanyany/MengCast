import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findPlan, site } from '#/config/site'
import { processWorkersPaymentEvent as processPaymentEvent } from '#/server/platform/workers-payment-events'
import type { PaidEvent } from '#/server/payments/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const start = '2026-10-01T00:00:00.000Z'
const end = '2026-11-01T00:00:00.000Z'

describe('订阅首付公开入账入口', () => {
  let db: DatabaseSync
  let env: Env

  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db)
    // 使用真实通知流程，邮件 binding 隔离在本地，禁止外部网络副作用。
    env = { DB: d1Shim(db), KV: kvShim(), SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test',
      EMAIL: { send: async () => ({ messageId: 'local-mail' }) }, STRIPE_PRODUCTS: '{"monthly":"prod_month"}' } as unknown as Env
    for (const id of ['buyer', 'inviter']) {
      db.prepare('INSERT INTO users (id, email, credits, status, created_at) VALUES (?, ?, 0, ?, ?)')
        .run(id, `${id}@example.test`, 'active', start)
    }
    db.prepare("INSERT INTO referrals (invitee_id, inviter_id, status, created_at) VALUES ('buyer', 'inviter', 'pending', ?)").run(start)
  })
  afterEach(() => db.close())

  // checkout 快照故意不同于当前套餐，确保首付锁价与锁定积分均被保留。
  function order(planId = 'monthly') {
    db.prepare(`INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
      VALUES ('ord_start', 'buyer', 'stripe', ?, 17, 1234, 'USD', 'pending', ?, ?)`).run(planId, start, start)
  }
  function event(patch: Partial<PaidEvent> = {}): PaidEvent {
    return { kind: 'paid', eventId: 'evt_start', eventType: 'payment.paid', orderId: 'ord_start',
      providerOrderId: 'remote_order', providerPaymentId: 'pay_start', productId: 'prod_month',
      paidAmount: '12.34', paidCurrency: 'USD', paidAmountCents: 1234,
      subscription: { providerSubscriptionId: 'remote_sub', periodStart: start, periodEnd: end }, ...patch }
  }
  const process = (paid: PaidEvent) => processPaymentEvent(env, 'stripe', paid, '{}')

  it('重复事件和同业务不同事件只建一订阅、一订单和一批次，邀请奖励也只发一次', async () => {
    order()
    expect((await process(event())).status).toBe('processed')
    expect((await process(event())).status).toBe('duplicate')
    expect((await process(event({ eventId: 'evt_other' }))).status).toBe('duplicate')
    expect(db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 1 })
    expect(db.prepare("SELECT amount, remaining, expires_at FROM credit_grants WHERE user_id = 'buyer'").all())
      .toEqual([{ amount: 17, remaining: 17, expires_at: end }])
    expect(db.prepare('SELECT amount_cents, credits_per_month, current_order_id, next_grant_at FROM subscriptions').get())
      .toEqual({ amount_cents: 1234, credits_per_month: 17, current_order_id: 'ord_start', next_grant_at: null })
    expect(db.prepare('SELECT status, reward_order_id FROM referrals').get()).toEqual({ status: 'rewarded', reward_order_id: 'ord_start' })
    expect(db.prepare("SELECT credits FROM users WHERE id = 'inviter'").get()).toEqual({ credits: site.referralRewardCredits })
    expect(db.prepare(`SELECT u.credits AS balance,
      (SELECT SUM(remaining) FROM credit_grants WHERE user_id = u.id) AS grants,
      (SELECT SUM(delta) FROM credit_ledger WHERE user_id = u.id) AS ledger FROM users u WHERE id = 'buyer'`).get())
      .toEqual({ balance: 17, grants: 17, ledger: 17 })
    expect(db.prepare("SELECT o.status, o.subscription_id = s.id AS linked FROM orders o JOIN subscriptions s ON s.current_order_id = o.id").get())
      .toEqual({ status: 'paid', linked: 1 })
  })

  it.each([{ paidAmountCents: 1233 }, { productId: 'wrong_product' }])('少付或错商品不建订阅、不发积分：%j', async (patch) => {
    order()
    expect((await process(event(patch))).status).toBe('mismatch')
    expect(db.prepare('SELECT COUNT(*) AS n FROM subscriptions').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM credit_grants').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT status, provider_payment_id FROM orders").get()).toEqual({ status: 'pending', provider_payment_id: 'pay_start' })
    expect(db.prepare('SELECT SUM(credits) AS balance FROM users').get()).toEqual({ balance: 0 })
  })

  it('年付首批只发一个月，剩余月份等待补发', async () => {
    order('yearly')
    const plan = findPlan('yearly')!
    expect(plan.interval).toBe('year')
    expect((await process(event({ productId: null, subscription: {
      providerSubscriptionId: 'remote_year', periodStart: start, periodEnd: '2027-10-01T00:00:00.000Z',
    } }))).status).toBe('processed')
    expect(db.prepare("SELECT expires_at FROM credit_grants WHERE user_id = 'buyer'").all()).toEqual([{ expires_at: end }])
    expect(db.prepare('SELECT grants_done, next_grant_at FROM subscriptions').get()).toEqual({ grants_done: 1, next_grant_at: end })
  })
})
