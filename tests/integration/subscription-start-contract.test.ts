import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processSubscriptionStart } from '../../src/server/order-subscription-start'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const charge = { providerSubscriptionId: 'remote', periodStart: '2026-10-27T00:00:00.000Z' }
const event: PaidEvent = { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order', providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
for (const backend of ['d1', 'postgres'] as const) describe(`公共订阅首付 ${backend}`, () => {
  /** 独占数据库并注入原生适配器，避免以模拟事务代替回滚验证。 */
  async function setup(plan = 'monthly') {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    await h.database.execute(`UPDATE orders SET package_id='${plan}'`)
    const dependencies = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'local.example', expectedProductId: () => 'product', referralCredits: async () => 0,
      notifyPaid: vi.fn(async () => {}), renew: vi.fn(async () => ({ status: 'ignored' as const, orderId: null })),
    }
    return { ...h, dependencies, pay: (patch: Partial<PaidEvent> = {}, remote = 'remote') => processSubscriptionStart(dependencies, 'mock', { ...event, ...patch }, { ...charge, providerSubscriptionId: remote }, '{}') }
  }
  it('同订单不同事件及订阅号并发只激活一次，不改绑且只通知一次', async () => {
    const h = await setup()
    try {
      const results = await Promise.all([h.pay(), h.pay({ eventId: 'other' }, 'different')])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'processed'])
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(await h.database.query('SELECT * FROM subscriptions')).toHaveLength(1)
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
      expect(await h.pay()).toMatchObject({ status: 'duplicate' })
    } finally { await h.close() }
  })
  it.each([{ paidAmountCents: 99 }, { productId: 'wrong' }])('核价失败不建订阅 %j', async (patch) => {
    const h = await setup()
    try {
      expect(await h.pay(patch)).toMatchObject({ status: 'mismatch' })
      expect(await h.database.query('SELECT * FROM subscriptions')).toHaveLength(0)
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
      expect(h.dependencies.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it.each(['monthly', 'yearly'])('保留 %s 首月有效期及补发时间', async (plan) => {
    const h = await setup(plan)
    try {
      expect(await h.pay()).toMatchObject({ status: 'processed' })
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: '2026-11-27T00:00:00.000Z' })
      expect(await h.database.first('SELECT next_grant_at FROM subscriptions')).toEqual({ next_grant_at: plan === 'yearly' ? '2026-11-27T00:00:00.000Z' : null })
    } finally { await h.close() }
  })
  it('未知末尾约束失败整体回滚且允许重试', async () => {
    const h = await setup()
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_paid BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT,'unknown_start_check'); END")
      else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_start_check CHECK(status <> 'paid')")
      await expect(h.pay()).rejects.toThrow('unknown_start_check')
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.query('SELECT * FROM subscriptions')).toHaveLength(0)
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('failed')
      await h.database.execute(h.d1 ? 'DROP TRIGGER reject_paid' : 'ALTER TABLE orders DROP CONSTRAINT unknown_start_check')
      expect(await h.pay()).toMatchObject({ status: 'processed' })
    } finally { await h.close() }
  })
  it('已成功提交后的通知故障不改写事件且重放不再通知', async () => {
    const h = await setup()
    try {
      const failure = new Error('notification unavailable')
      h.dependencies.notifyPaid = vi.fn(async () => { throw failure })
      await expect(h.pay()).rejects.toBe(failure)
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('processed')
      expect(await h.pay()).toMatchObject({ status: 'duplicate' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it('远端订阅属于其他买家时拒绝，不把冲突订单当重复', async () => {
    const h = await setup()
    try {
      await h.pay()
      await h.seed({ userId: 'stranger', orderId: 'foreign', generationId: 'foreign-generation' })
      await expect(h.pay({ eventId: 'foreign-event', orderId: 'foreign', providerPaymentId: 'new-payment' })).rejects.toThrow('Subscription buyer mismatch')
      expect(await h.database.first("SELECT credits FROM users WHERE id='stranger'")).toEqual({ credits: 0 })
      expect(h.dependencies.renew).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('不同买家争抢同远端订阅号，败方不能误判重复或入账', async () => {
    const h = await setup()
    try {
      await h.seed({ userId: 'stranger', orderId: 'foreign', generationId: 'foreign-generation' })
      await h.database.execute("UPDATE orders SET package_id='monthly' WHERE id='foreign'")
      const results = await Promise.allSettled([h.pay(), h.pay({ eventId: 'foreign-event', orderId: 'foreign', providerPaymentId: 'foreign-payment' })])
      expect(results.filter((r) => r.status === 'fulfilled' && r.value.status === 'processed')).toHaveLength(1)
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
      expect(await h.database.first('SELECT SUM(credits) AS total FROM users')).toEqual({ total: backend === 'postgres' ? '10' : 10 })
      expect(h.dependencies.renew).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('同买家已有订阅交回续费，已退款支付号仍是重复', async () => {
    const h = await setup()
    try {
      await h.pay()
      expect(await h.pay({ eventId: 'renew', providerPaymentId: 'new-payment' })).toMatchObject({ status: 'ignored' })
      expect(h.dependencies.renew).toHaveBeenCalledTimes(1)
      await h.database.execute("UPDATE orders SET status='refunded' WHERE id='order'")
      expect(await h.pay({ eventId: 'replay' })).toMatchObject({ status: 'duplicate', orderId: 'order' })
      expect(h.dependencies.renew).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it.each(['event', 'ledger'])('诊断故障不覆盖原始 %s 冲突', async (kind) => {
    const h = await setup()
    try {
      const failure = Object.assign(new Error('original conflict'), { code: '23505', table: kind === 'event' ? 'payment_events' : 'credit_ledger',
        constraint: kind === 'event' ? 'payment_events_provider_event_id_key' : 'credit_ledger_idempotency_key_key' })
      h.dependencies.store.commit = async () => { throw failure }
      if (kind === 'event') h.dependencies.store.seen = vi.fn().mockResolvedValueOnce(null).mockRejectedValue(new Error('read failed'))
      else h.dependencies.store.hasSubscriptionPurchase = async () => { throw new Error('proof failed') }
      await expect(h.pay()).rejects.toBe(failure)
    } finally { await h.close() }
  })
  it('未知唯一约束和诊断故障保留原错与堆栈', async () => {
    const h = await setup()
    try {
      const failure = Object.assign(new Error('unknown unique'), { code: '23505', table: 'subscriptions', constraint: 'unknown_unique' })
      h.dependencies.store.commit = async () => { throw failure }
      h.dependencies.store.recordFailure = async () => { throw new Error('record unavailable') }
      await expect(h.pay()).rejects.toBe(failure)
      expect(failure.stack).toContain('unknown unique')
    } finally { await h.close() }
  })
})
