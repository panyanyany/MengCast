import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processOneTimePayment, type OneTimePaymentDependencies } from '../../src/server/order-payment'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const paid: PaidEvent = { kind: 'paid', eventId: 'event', eventType: 'paid', orderId: 'order', providerOrderId: 'session', providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
for (const backend of ['d1', 'postgres'] as const) describe(`公共付款 ${backend}`, () => {
  /** 每次独占真实数据库，两种适配共用同一行为断言。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    const dependencies: OneTimePaymentDependencies = {
      store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'local.example', expectedProductId: () => 'product', referralCredits: async () => 0, notifyPaid: vi.fn(async () => {}),
    }
    return { ...h, dependencies, pay: (event = paid) => processOneTimePayment(dependencies, 'mock', event, '{}') }
  }
  it('同一事件和不同事件并发只入账一次且只通知一次', async () => {
    const h = await setup()
    try {
      const results = await Promise.all([h.pay(), h.pay(), h.pay({ ...paid, eventId: 'other' })])
      expect(results.filter((r) => r.status === 'processed')).toHaveLength(1)
      expect(results.filter((r) => r.status === 'duplicate')).toHaveLength(2)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
      expect(await h.dependencies.store.seen('mock', 'other')).toBe('processed')
    } finally { await h.close() }
  })
  it.each([{ paidAmountCents: 99 }, { productId: 'wrong' }, { packageId: 'wrong' }])('不符付款不入账 %j', async (patch) => {
    const h = await setup()
    try {
      expect(await h.pay({ ...paid, ...patch })).toMatchObject({ status: 'mismatch', orderId: 'order' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(h.dependencies.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it('订阅套餐缺少扣款信息不能发永久积分', async () => {
    const h = await setup()
    try {
      await h.database.execute("UPDATE orders SET package_id='monthly'")
      expect(await h.pay()).toMatchObject({ status: 'mismatch', note: 'plan monthly paid without subscription' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, order: 'pending' })
    } finally { await h.close() }
  })
  it('已提交后的通知故障不改写成功事件，重放不再次通知', async () => {
    const h = await setup()
    try {
      const failure = new Error('notification unavailable')
      h.dependencies.notifyPaid = vi.fn(async () => { throw failure })
      await expect(h.pay()).rejects.toBe(failure)
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('processed')
      expect(await h.read(seed)).toMatchObject({ balance: 10, order: 'paid' })
      expect(await h.pay()).toMatchObject({ status: 'duplicate' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it('缺失订单区分本站孤单和其它站并记录事件', async () => {
    const h = await setup()
    try {
      expect(await h.pay({ ...paid, orderId: 'missing' })).toMatchObject({ status: 'orphan' })
      expect(await h.pay({ ...paid, orderId: 'missing', eventId: 'foreign', site: 'other.example' })).toMatchObject({ status: 'ignored' })
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('orphan')
      expect(await h.dependencies.store.seen('mock', 'foreign')).toBe('ignored')
    } finally { await h.close() }
  })
  it('订单写入失败整体回滚、原错保留且failed允许重试', async () => {
    const h = await setup()
    try {
      if (h.d1) await h.database.execute("CREATE TRIGGER reject_paid BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT,'unknown_contract_check'); END")
      else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_contract_check CHECK(status <> 'paid')")
      await expect(h.pay()).rejects.toThrow('unknown_contract_check')
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
      expect(await h.dependencies.store.seen('mock', 'event')).toBe('failed')
      await h.database.execute(h.d1 ? 'DROP TRIGGER reject_paid' : 'ALTER TABLE orders DROP CONSTRAINT unknown_contract_check')
      expect(await h.pay()).toMatchObject({ status: 'processed' })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it.each(['event', 'ledger'] as const)('诊断读取失败时保留原始 %s 冲突', async (kind) => {
    const h = await setup()
    try {
      const original = Object.assign(new Error('original conflict'), { code: '23505', table: kind === 'event' ? 'payment_events' : 'credit_ledger',
        constraint: kind === 'event' ? 'payment_events_provider_event_id_key' : 'credit_ledger_idempotency_key_key' })
      h.dependencies.store.commit = async () => { throw original }
      if (kind === 'event') h.dependencies.store.seen = vi.fn().mockResolvedValueOnce(null).mockRejectedValue(new Error('diagnostic failure'))
      else h.dependencies.store.findOrder = vi.fn().mockResolvedValueOnce(await h.dependencies.store.findOrder('mock', paid)).mockRejectedValue(new Error('diagnostic failure'))
      await expect(h.pay()).rejects.toBe(original)
    } finally { await h.close() }
  })
  it('未知唯一错误和失败记录故障不能被已有成功状态吞掉', async () => {
    const h = await setup()
    try {
      const original = Object.assign(new Error('unknown unique'), { code: '23505', table: 'orders', constraint: 'unknown_unique' })
      h.dependencies.store.seen = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('processed')
      h.dependencies.store.commit = async () => { throw original }
      h.dependencies.store.recordFailure = async () => { throw new Error('failure log unavailable') }
      await expect(h.pay()).rejects.toBe(original)
      expect(original.stack).toContain('unknown unique')
    } finally { await h.close() }
  })
})
