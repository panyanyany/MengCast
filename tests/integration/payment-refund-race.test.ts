import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { processPaymentEvent } from '../../src/server/orders'
import type { PaidEvent } from '../../src/server/payments/types'
const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const paid: PaidEvent = { kind: 'paid', eventId: 'paid', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
/** 只暂停外部设置读取，让真实付款预读与真实退款提交形成确定的交错。 */
function gate() {
  let entered!: () => void, release!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { ready, release, read: async () => { entered(); await wait; return 0 } }
}
/** 原生入口和独立 PostgreSQL 实例共同证明终态及完整账务结果。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  const store = createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! })
  const deps = { store, refunds: h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!), siteDomain: 'local', expectedProductId: () => null,
    referralCredits: async () => 0, notifyPaid: vi.fn(async () => {}) }
  return { ...h, deps, pay: (event = paid) => processPaymentEvent(deps, 'mock', event, '{}') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 付款规划并发保护`, () => {
  for (const reward of [0, 7]) it(`mismatch 退款结案后，陈旧付款不能恢复订单或首次入账，奖励 ${reward}`, async () => {
    const h = await setup(backend), pause = gate()
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('inviter','inviter@example.com','2026-10-27')")
      await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','inviter','pending','2026-10-27')")
      expect(await h.pay({ ...paid, eventId: 'short', paidAmountCents: 50 })).toMatchObject({ status: 'mismatch' })
      h.deps.referralCredits = async () => { await pause.read(); return reward }
      const pending = h.pay()
      await pause.ready
      await processPaymentEvent(h.deps, 'mock', { kind: 'refunded', eventId: 'refund', eventType: 'refunded', orderId: 'order', providerPaymentId: 'payment', refundId: 'refund', refundAmountCents: 50, originalAmountCents: 50 }, '{}')
      pause.release()
      expect(await pending).toMatchObject({ status: 'duplicate', orderId: 'order' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'refunded' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 0 })
      expect(await h.database.first("SELECT status FROM referrals WHERE invitee_id='buyer'")).toEqual({ status: 'pending' })
      expect(await h.deps.store.seen('mock', 'paid')).toBe('processed')
      expect(h.deps.notifyPaid).not.toHaveBeenCalled()
    } finally { pause.release(); await h.close() }
  })
  it('正常付款完整入账且只在提交后通知', async () => {
    const h = await setup(backend)
    try {
      expect(await h.pay()).toMatchObject({ status: 'processed' })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(h.deps.notifyPaid).toHaveBeenCalledExactlyOnceWith('order')
    } finally { await h.close() }
  })
  for (const change of ['owner', 'price'] as const) it(`锁前${change}变化不能沿用陈旧规划`, async () => {
    const h = await setup(backend), pause = gate()
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2026-10-27')")
      h.deps.referralCredits = pause.read
      const pending = h.pay()
      // 先安装拒绝断言，避免有意失败的业务 promise 被当作未处理异常。
      const rejected = expect(pending).rejects.toThrow('Payment order snapshot changed')
      await pause.ready
      await h.database.execute(change === 'owner' ? "UPDATE orders SET user_id='other'" : 'UPDATE orders SET amount_cents=200')
      pause.release()
      await rejected
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_grants')).toEqual([])
      expect(await h.deps.store.seen('mock', 'paid')).toBe('failed')
      expect(h.deps.notifyPaid).not.toHaveBeenCalled()
    } finally { pause.release(); await h.close() }
  })
  it('未知故障及诊断失败保留原异常身份和堆栈', async () => {
    const h = await setup(backend), failure = new Error('unrelated dependency failure'), stack = failure.stack
    try {
      h.deps.referralCredits = async () => { throw failure }
      vi.spyOn(h.deps.store, 'recordFailure').mockRejectedValue(new Error('diagnostic failure'))
      await expect(h.pay()).rejects.toBe(failure)
      expect(failure.stack).toBe(stack)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(h.deps.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it('首付零积分退款后，陈旧激活不能建订阅或首次入账', async () => {
    const h = await setup(backend), pause = gate()
    try {
      await h.database.execute("UPDATE orders SET package_id='monthly'")
      const subscription = { providerSubscriptionId: 'remote', periodStart: '2026-10-27T00:00:00.000Z' }
      expect(await h.pay({ ...paid, eventId: 'short', paidAmountCents: 50, subscription })).toMatchObject({ status: 'mismatch' })
      h.deps.referralCredits = pause.read
      const pending = h.pay({ ...paid, providerPaymentId: 'corrected-payment', subscription })
      const rejected = expect(pending).rejects.toThrow('Subscription activation order changed')
      await pause.ready
      await processPaymentEvent(h.deps, 'mock', { kind: 'refunded', eventId: 'refund', eventType: 'refunded', orderId: 'order', providerPaymentId: 'payment', refundId: 'refund', refundAmountCents: 50, originalAmountCents: 50 }, '{}')
      pause.release()
      await rejected
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'refunded' })
      expect(await h.database.query('SELECT * FROM subscriptions')).toEqual([])
      expect(h.deps.notifyPaid).not.toHaveBeenCalled()
      expect(await h.pay({ ...paid, providerPaymentId: 'corrected-payment', subscription })).toMatchObject({ status: 'duplicate' })
    } finally { pause.release(); await h.close() }
  })
  it('未知末尾 CHECK 整体回滚且不冒充付款快照竞争', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_paid BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT,'unknown_payment_check'); END")
      else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_payment_check CHECK(status <> 'paid')")
      await expect(h.pay()).rejects.toThrow('unknown_payment_check')
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.deps.store.seen('mock', 'paid')).toBe('failed')
      expect(h.deps.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })

  it('邀请奖励竞争重计划仍携带付款身份断言并原子入账', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('inviter','inviter@example.com','2026-10-27')")
      await h.database.execute("INSERT INTO referrals(invitee_id,inviter_id,status,created_at) VALUES ('buyer','inviter','pending','2026-10-27')")
      await h.database.execute("INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at) VALUES ('second','buyer','mock','starter',10,100,'USD','2026-10-27','2026-10-27')")
      h.deps.referralCredits = async () => 7
      const results = await Promise.all([h.pay(), h.pay({ ...paid, eventId: 'second', orderId: 'second', providerPaymentId: 'second' })])
      expect(results.map((r) => r.status)).toEqual(['processed', 'processed'])
      expect(await h.read(seed)).toMatchObject({ balance: 20, ledger: 20, grants: 20, order: 'paid' })
      expect(await h.database.first("SELECT credits FROM users WHERE id='inviter'")).toEqual({ credits: 7 })
      expect(await h.database.query("SELECT * FROM credit_ledger WHERE reason='referral'")).toHaveLength(1)
      expect(h.deps.notifyPaid).toHaveBeenCalledTimes(2)
    } finally { await h.close() }
  })

})
