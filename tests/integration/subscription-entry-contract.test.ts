import { processWorkersPaymentEvent } from '../../src/server/platform/workers-payment-events'
import { describe, expect, it, vi } from 'vitest'
import { processPaymentEvent, type PaymentEventDependencies } from '../../src/server/orders'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createBusinessHarness } from './business-harness'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const event: PaidEvent = { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order', providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100, subscription: { providerSubscriptionId: 'remote', periodStart: '2026-10-27T00:00:00.000Z' } }
for (const backend of ['d1', 'postgres'] as const) describe(`真实订阅入口 ${backend}`, () => {
  /** 原生依赖直接传入公共事件入口，不构造 PostgreSQL 的 Cloudflare Env。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    await h.database.execute("UPDATE orders SET package_id='monthly'")
    const dependencies: PaymentEventDependencies = {
      store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'local.example', expectedProductId: () => null, referralCredits: async () => 0,
      notifyPaid: vi.fn(async () => {}),
    }
    return { ...h, dependencies, pay: (patch: Partial<PaidEvent> = {}) => processPaymentEvent(dependencies, 'mock', { ...event, ...patch }, '{}') }
  }
  it('同事件及不同事件/远端号并发只提交与通知一次', async () => {
    const h = await setup()
    try {
      const results = await Promise.all([h.pay(), h.pay(), h.pay({ eventId: 'other', subscription: { providerSubscriptionId: 'different' } })])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'duplicate', 'processed'])
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, order: 'paid' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it('少付保留待付状态，旧首单的新支付交续费而非重复', async () => {
    const h = await setup()
    try {
      expect(await h.pay({ paidAmountCents: 99 })).toMatchObject({ status: 'mismatch' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
      await h.pay({ eventId: 'success' })
      expect(await h.pay({ eventId: 'renew', providerPaymentId: 'new-payment' })).toMatchObject({ status: 'processed' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(2)
      expect(await h.read(seed)).toMatchObject({ balance: 20, ledger: 20 })
    } finally { await h.close() }
  })
  it('同支付不同事件并发只入账通知一次，少付订单可原地恢复', async () => {
    const h = await setup()
    try {
      await h.pay()
      const renewal = { providerPaymentId: 'renewal-payment', subscription: { providerSubscriptionId: 'remote', periodStart: '2026-11-27T00:00:00.000Z' } }
      const before = await h.database.first('SELECT current_order_id FROM subscriptions')
      expect(await h.pay({ ...renewal, eventId: 'short', paidAmountCents: 99 })).toMatchObject({ status: 'mismatch' })
      expect(await h.database.first('SELECT current_order_id FROM subscriptions')).toEqual(before)
      const results = await Promise.all([h.pay({ ...renewal, eventId: 'renew1' }), h.pay({ ...renewal, eventId: 'renew2' })])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'processed'])
      expect(await h.read(seed)).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      expect(await h.database.query("SELECT * FROM orders WHERE status='paid'")).toHaveLength(2)
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })
  it('同一少付事件并发只记录一次异常，不发积分', async () => {
    const h = await setup()
    try {
      await h.pay()
      const payment = { eventId: 'same-short', providerPaymentId: 'same-short', paidAmountCents: 99 }
      const results = await Promise.all([h.pay(payment), h.pay(payment)])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'mismatch'])
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10 })
      expect(await h.database.query("SELECT * FROM payment_events WHERE event_id='same-short'")).toHaveLength(1)
    } finally { await h.close() }
  })
  it('锁后价格改变必须重读核价，缺支付号只记异常事件', async () => {
    const h = await setup()
    try {
      await h.pay()
      const commit = h.dependencies.store.commit.bind(h.dependencies.store)
      let changed = false
      h.dependencies.store.commit = async (command) => {
        if (command.kind === 'renewal' && !changed) {
          changed = true
          await h.database.execute('UPDATE subscriptions SET amount_cents=200')
        }
        return commit(command)
      }
      expect(await h.pay({ eventId: 'repriced', providerPaymentId: 'repriced' })).toMatchObject({ status: 'mismatch' })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10 })
      const sub = await h.database.first<{ current_order_id: string }>('SELECT current_order_id FROM subscriptions')
      expect(await h.pay({ eventId: 'no-payment', providerPaymentId: undefined })).toMatchObject({ status: 'mismatch', orderId: sub!.current_order_id })
      expect(await h.database.query('SELECT * FROM orders')).toHaveLength(2)
    } finally { await h.close() }
  })
  it('终止订阅不复活，历史价格和批次耗尽仍可证明重放，损坏原始批次必须报错', async () => {
    const h = await setup()
    try {
      await h.pay()
      await h.database.execute("UPDATE subscriptions SET status='canceled', cancel_at_period_end=1")
      expect(await h.pay({ eventId: 'late', providerPaymentId: 'late' })).toMatchObject({ status: 'processed' })
      expect(await h.database.first('SELECT status,cancel_at_period_end FROM subscriptions')).toEqual({ status: 'canceled', cancel_at_period_end: 1 })
      await h.database.execute('UPDATE subscriptions SET credits_per_month=20,amount_cents=200')
      const credits = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
      await credits.execute({ accountIds: ['buyer'], steps: [{ kind: 'ledger', entry: { userId: 'buyer', delta: -20, reason: 'generation', refId: 'consume', idempotencyKey: 'generation:consume' } }] })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      expect(await h.pay({ eventId: 'history', providerPaymentId: 'late' })).toMatchObject({ status: 'duplicate' })
      await h.database.execute('DELETE FROM credit_grants')
      await expect(h.pay({ eventId: 'broken-history', providerPaymentId: 'late' })).rejects.toThrow('Subscription purchase proof mismatch')
      expect(await h.dependencies.store.seen('mock', 'broken-history')).toBe('failed')
    } finally { await h.close() }
  })
  it('续费尾写 CHECK 回滚所有业务写入，未知错误和失败日志故障保留原错', async () => {
    const h = await setup()
    try {
      await h.pay()
      if (backend === 'd1') await h.database.execute("CREATE TRIGGER renewal_tail_failure BEFORE UPDATE ON subscriptions BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: renewal_tail_failure'); END")
      else await h.database.execute("ALTER TABLE subscriptions ADD CONSTRAINT renewal_tail_failure CHECK (current_order_id='order')")
      await expect(h.pay({ eventId: 'tail', providerPaymentId: 'tail' })).rejects.toThrow('renewal_tail_failure')
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.database.query('SELECT * FROM orders')).toHaveLength(1)
      expect(await h.dependencies.store.seen('mock', 'tail')).toBe('failed')
      const error = new Error('original stack retained')
      h.dependencies.store.commit = async () => { throw error }
      h.dependencies.store.recordFailure = async () => { throw new Error('logging unavailable') }
      await expect(h.pay({ eventId: 'unknown', providerPaymentId: 'unknown' })).rejects.toBe(error)
    } finally { await h.close() }
  })
  it('续费通知失败保留成功事件和唯一账务', async () => {
    const h = await setup()
    try {
      await h.pay()
      const error = new Error('renewal notification unavailable')
      h.dependencies.notifyPaid = vi.fn(async () => { throw error })
      await expect(h.pay({ eventId: 'notify-renewal', providerPaymentId: 'notify-renewal' })).rejects.toBe(error)
      expect(await h.dependencies.store.seen('mock', 'notify-renewal')).toBe('processed')
      expect(await h.pay({ eventId: 'notify-replay', providerPaymentId: 'notify-renewal' })).toMatchObject({ status: 'duplicate' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
      expect(await h.read(seed)).toMatchObject({ balance: 20, ledger: 20 })
    } finally { await h.close() }
  })
  it('通知失败保留成功事件，重放不再通知', async () => {
    const h = await setup()
    try {
      const error = new Error('notification unavailable')
      h.dependencies.notifyPaid = vi.fn(async () => { throw error })
      await expect(h.pay()).rejects.toBe(error)
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('processed')
      expect(await h.pay()).toMatchObject({ status: 'duplicate' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
})

/** 旧四参数入口必须使用同一个首付服务，不能仅证明新依赖入口可用。 */
it('兼容 Env 四参数且续费保留旧能力，不重复记录首付或通知', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed(seed)
    await h.database.execute("UPDATE orders SET package_id='monthly'")
    const env = { DB: h.d1, KV: h.kv, SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test',
      EMAIL: { send: async () => ({ messageId: 'local-mail' }) } } as unknown as Env
    expect(await processWorkersPaymentEvent(env, 'mock', event, '{}')).toMatchObject({ status: 'processed' })
    expect(await h.database.query('SELECT * FROM payment_events')).toHaveLength(1)
    expect(await processWorkersPaymentEvent(env, 'mock', { ...event, eventId: 'renew', providerPaymentId: 'next-payment', subscription: { providerSubscriptionId: 'remote', periodStart: '2026-11-27T00:00:00.000Z', periodEnd: '2026-12-27T00:00:00.000Z' } }, '{}')).toMatchObject({ status: 'processed' })
    expect(await h.database.query('SELECT * FROM payment_events')).toHaveLength(2)
    expect(await h.database.query("SELECT * FROM orders WHERE status='paid'")).toHaveLength(2)
    expect(await processWorkersPaymentEvent(env, 'mock', event, '{}')).toMatchObject({ status: 'duplicate' })
  } finally { await h.close() }
})

/** 旧入口不得根据别人的远端订阅号把陌生订单当成该账户续费。 */
it('旧 Env 入口拒绝另一买家复用远端订阅号', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed(seed)
    await h.database.execute("UPDATE orders SET package_id='monthly'")
    const env = { DB: h.d1, KV: h.kv, SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test', EMAIL: { send: async () => ({ messageId: 'local-mail' }) } } as unknown as Env
    await processWorkersPaymentEvent(env, 'mock', event, '{}')
    await h.seed({ userId: 'stranger', orderId: 'foreign', generationId: 'foreign-generation' })
    await expect(processWorkersPaymentEvent(env, 'mock', { ...event, eventId: 'foreign-event', orderId: 'foreign', providerPaymentId: 'foreign-payment' }, '{}')).rejects.toThrow('Subscription buyer mismatch')
    expect(await h.database.first("SELECT credits FROM users WHERE id='buyer'")).toEqual({ credits: 10 })
    expect(await h.database.first("SELECT credits FROM users WHERE id='stranger'")).toEqual({ credits: 0 })
    expect(await h.database.first("SELECT status FROM payment_events WHERE event_id='foreign-event'")).toEqual({ status: 'failed' })
  } finally { await h.close() }
})

/** 无关唯一约束不能被当成重复付款，旧入口也须保留原始异常。 */
it('旧 Env 续费遇到未知唯一约束整批回滚并记录失败', async () => {
  const h = await createBusinessHarness('d1')
  try {
    await h.seed(seed)
    await h.database.execute("UPDATE orders SET package_id='monthly'")
    const env = { DB: h.d1, KV: h.kv, SITE_URL: 'https://example.test', EMAIL_FROM: 'test@example.test', EMAIL: { send: async () => ({ messageId: 'local-mail' }) } } as unknown as Env
    await processWorkersPaymentEvent(env, 'mock', event, '{}')
    await h.database.execute('CREATE UNIQUE INDEX unexpected_package_unique ON orders(package_id)')
    await expect(processWorkersPaymentEvent(env, 'mock', { ...event, eventId: 'unknown', providerPaymentId: 'next-payment' }, '{}')).rejects.toThrow('UNIQUE constraint failed: orders.package_id')
    expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10 })
    expect(await h.database.first("SELECT status FROM payment_events WHERE event_id='unknown'")).toEqual({ status: 'failed' })
  } finally { await h.close() }
})
