import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processWorkersPaymentEvent as processPaymentEvent } from '#/server/platform/workers-payment-events'
import type { SubscriptionEvent } from '#/server/payments/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

const start = '2030-01-01T00:00:00.000Z'
const end = '2030-02-01T00:00:00.000Z'
const stateAt = '2030-01-03T00:00:00.000Z'

describe('订阅状态公开入账入口', () => {
  let db: DatabaseSync
  let env: Env
  beforeEach(async () => {
    db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db)
    // 通知仍走真实业务，邮件 binding 本地隔离，意外外网请求立即失败。
    vi.stubGlobal('fetch', () => { throw new Error('unexpected external request') })
    env = { DB: d1Shim(db), KV: kvShim(), SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test',
      EMAIL: { send: async () => ({ messageId: 'local-mail' }) } } as unknown as Env
    db.prepare("INSERT INTO users (id, email, credits, status, created_at) VALUES ('buyer', 'buyer@example.test', 0, 'active', ?)").run(start)
    db.prepare(`INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
      VALUES ('ord_start', 'buyer', 'stripe', 'monthly', 17, 1234, 'USD', 'pending', ?, ?)`).run(start, start)
    await processPaymentEvent(env, 'stripe', { kind: 'paid', eventId: 'evt_paid', eventType: 'payment.paid', orderId: 'ord_start',
      providerOrderId: null, providerPaymentId: 'pay_start', productId: null, paidAmount: '12.34', paidCurrency: 'USD', paidAmountCents: 1234,
      subscription: { providerSubscriptionId: 'remote_sub', periodStart: start, periodEnd: end } }, '{}')
  })
  afterEach(() => { db.close(); vi.unstubAllGlobals() })

  // 默认只更新取消标志，未提供的状态和周期必须保留。
  function event(patch: Partial<SubscriptionEvent> = {}): SubscriptionEvent {
    return { kind: 'subscription', orderId: null, eventId: 'evt_state', eventType: 'subscription.updated', providerSubscriptionId: 'remote_sub',
      providerCustomerId: null, productId: null, site: null, status: null, cancelAtPeriodEnd: true, periodStart: null, periodEnd: null, occurredAt: stateAt, ...patch }
  }
  const process = (state: SubscriptionEvent) => processPaymentEvent(env, 'stripe', state, '{}')
  const subscription = () => db.prepare('SELECT status, cancel_at_period_end, state_at, ended_at FROM subscriptions').get()

  it('取消、恢复、终止和重放保持状态与账务一致', async () => {
    expect((await process(event())).status).toBe('processed')
    expect(subscription()).toEqual({ status: 'active', cancel_at_period_end: 1, state_at: stateAt, ended_at: null })
    expect((await process(event())).status).toBe('duplicate')
    await process(event({ eventId: 'evt_resume', occurredAt: '2030-01-04T00:00:00.000Z', cancelAtPeriodEnd: false }))
    expect(subscription()).toMatchObject({ status: 'active', cancel_at_period_end: 0, ended_at: null })
    await process(event({ eventId: 'evt_end', occurredAt: '2030-01-05T00:00:00.000Z', status: 'canceled', cancelAtPeriodEnd: null }))
    expect(subscription()).toMatchObject({ status: 'canceled', cancel_at_period_end: 0 })
    expect(subscription()!.ended_at).toEqual(expect.any(String))
    expect(db.prepare('SELECT next_grant_at FROM subscriptions').get()).toEqual({ next_grant_at: null })
    expect(db.prepare(`SELECT credits AS balance, (SELECT SUM(remaining) FROM credit_grants) AS grants,
      (SELECT SUM(delta) FROM credit_ledger) AS ledger FROM users`).get()).toEqual({ balance: 17, grants: 17, ledger: 17 })
  })

  it('迟到事件不回退状态、周期或批次到期日，并记录忽略原因', async () => {
    await process(event())
    const result = await process(event({ eventId: 'evt_late', occurredAt: start, status: 'expired', periodEnd: '2030-03-01T00:00:00.000Z' }))
    expect(result).toEqual({ status: 'ignored', orderId: 'ord_start', note: 'stale subscription event' })
    expect(subscription()).toMatchObject({ status: 'active', state_at: stateAt })
    expect(db.prepare('SELECT expires_at FROM credit_grants').get()).toEqual({ expires_at: end })
    expect(db.prepare("SELECT status, error FROM payment_events WHERE event_id = 'evt_late'").get())
      .toEqual({ status: 'ignored', error: 'stale subscription event' })
  })

  it('同一期校正同步当期批次到期日，新周期未扣款前不改旧批次', async () => {
    const corrected = '2030-02-01T03:00:00.000Z'
    await process(event({ periodEnd: corrected }))
    expect(db.prepare('SELECT current_period_end FROM subscriptions').get()).toEqual({ current_period_end: corrected })
    expect(db.prepare('SELECT expires_at, amount, remaining FROM credit_grants').get()).toEqual({ expires_at: corrected, amount: 17, remaining: 17 })
    await process(event({ eventId: 'evt_new_cycle', occurredAt: '2030-02-01T00:00:00.000Z', periodStart: end, periodEnd: '2030-03-01T00:00:00.000Z' }))
    expect(db.prepare('SELECT expires_at FROM credit_grants').get()).toEqual({ expires_at: corrected })
  })

  it('状态更新失败保留原异常并记录失败事件，不伪装为已处理', async () => {
    db.exec("CREATE TRIGGER reject_state BEFORE UPDATE ON subscriptions BEGIN SELECT RAISE(ABORT, 'state write rejected'); END")
    await expect(process(event())).rejects.toThrow('state write rejected')
    expect(subscription()).toMatchObject({ status: 'active', cancel_at_period_end: 0 })
    expect(db.prepare("SELECT status, error FROM payment_events WHERE event_id = 'evt_state'").get())
      .toEqual({ status: 'failed', error: 'state write rejected' })
  })

  it('按支付商及订阅号隔离，不匹配的订阅和别站事件不修改本地订阅', async () => {
    expect((await process(event({ providerSubscriptionId: 'other_sub' }))).note).toBe('subscription not found')
    expect((await processPaymentEvent(env, 'dodo', event({ eventId: 'evt_other_provider' }), '{}')).status).toBe('ignored')
    expect((await process(event({ eventId: 'evt_other_site', providerSubscriptionId: 'missing', site: 'other.example' }))).note)
      .toBe('subscription of another site: other.example')
    expect(subscription()).toMatchObject({ status: 'active', cancel_at_period_end: 0 })
  })
})
