import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { ledgerStatements } from '../../src/server/credits'
import type { RefundCommand } from '../../src/server/payments/refund-store'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
/** 每次独占 SQLite，并执行生产 D1 账务 SQL。 */
async function setup(paid = true) {
  const h = await createBusinessHarness('d1')
  await h.seed(seed)
  if (paid) {
    await h.d1!.batch(ledgerStatements(h.d1!, { userId: seed.userId, delta: 10, reason: 'purchase', refId: seed.orderId, idempotencyKey: 'order:order' }))
    await h.database.execute("UPDATE orders SET status='paid',paid_amount_cents=100,provider_payment_id='payment' WHERE id='order'")
  }
  return { ...h, store: createD1RefundStore(h.d1!) }
}
/** 业务退款键与事件键独立，用于验证两种幂等边界。 */
function command(key = 'refund', eventId?: string): RefundCommand {
  return { orderId: seed.orderId, refund: { refundKey: key, amountCents: 80, note: 'refund' }, now,
    ...(eventId ? { event: { provider: 'mock' as const, eventId, eventType: 'refunded', orderId: seed.orderId, status: 'processed' as const, error: null, payload: '{}', now } } : {}) }
}
describe('D1 原子退款', () => {
  it('不同退款键并发重读快照，累计金额与积分封顶', async () => {
    const h = await setup()
    try {
      await Promise.all([h.store.refund(command('a', 'a')), h.store.refund(command('b', 'b'))])
      expect(await h.database.first('SELECT refunded_amount_cents,refunded_credits,status FROM orders')).toEqual({ refunded_amount_cents: 100, refunded_credits: 10, status: 'refunded' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, grants: 0, ledger: 0 })
      expect(await h.store.seen('mock', 'b')).toBe('processed')
    } finally { await h.close() }
  })
  it('同退款键与同事件并发只回收一次，成功事件不被失败覆盖', async () => {
    const h = await setup()
    try {
      const input = command('same', 'same')
      const results = await Promise.all([h.store.refund(input), h.store.refund(input)])
      expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'processed'])
      expect(await h.read(seed)).toMatchObject({ balance: 2, grants: 2, ledger: 2 })
      await h.store.recordFailure({ ...input.event!, status: 'failed', error: 'later' })
      expect(await h.store.seen('mock', 'same')).toBe('processed')
      expect(await h.store.refund(command('same', 'late'))).toMatchObject({ status: 'duplicate' })
      expect(await h.store.seen('mock', 'late')).toBe('processed')
    } finally { await h.close() }
  })
  for (const target of ['orders', 'payment_events']) {
    it(`${target} 末尾约束失败回滚账务，原始异常保留且失败可重试`, async () => {
      const h = await setup()
      try {
        await h.database.execute(`CREATE TRIGGER reject_refund BEFORE ${target === 'orders' ? 'UPDATE' : 'INSERT'} ON ${target} BEGIN SELECT RAISE(ABORT,'unknown_refund_constraint'); END`)
        const input = command('key', 'event')
        await expect(h.store.refund(input)).rejects.toThrow(/unknown_refund_constraint/)
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
        expect(await h.store.seen('mock', 'event')).toBeNull()
        await h.database.execute('DROP TRIGGER reject_refund')
        await h.store.recordFailure({ ...input.event!, status: 'failed', error: 'retry' })
        expect(await h.store.refund(input)).toMatchObject({ status: 'processed' })
      } finally { await h.close() }
    })
  }
  it('退款先到抛错；未入账 mismatch 仅结案', async () => {
    const h = await setup(false)
    try {
      await expect(h.store.refund(command())).rejects.toThrow(/refund before payment/)
      await h.database.execute("INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,payload,created_at) VALUES ('m','mock','m','paid','order','mismatch','{}',?)", [now])
      expect(await h.store.refund(command('m', 'm-refund'))).toMatchObject({ status: 'processed', note: 'refund of unfulfilled mismatch payment' })
      expect(await h.read(seed)).toMatchObject({ balance: 0, grants: 0, ledger: 0, order: 'refunded' })
    } finally { await h.close() }
  })
  it('未知异常保持原对象和堆栈，不能被已有成功退款掩盖', async () => {
    const h = await setup()
    try {
      await h.store.refund(command('done'))
      const original = new Error('CHECK constraint failed: unrelated_guard')
      const stack = original.stack
      const database = { prepare: h.d1!.prepare.bind(h.d1), batch: async () => { throw original } } as unknown as D1Database
      await expect(createD1RefundStore(database).refund(command('done', 'new'))).rejects.toBe(original)
      expect(original.stack).toBe(stack)
    } finally { await h.close() }
  })
  it('专用快照冲突只重试五次，耗尽后抛出原始异常', async () => {
    const h = await setup()
    try {
      const original = new Error('CHECK constraint failed: refund_snapshot_guard')
      let calls = 0
      const database = { prepare: h.d1!.prepare.bind(h.d1), batch: async () => { calls++; throw original } } as unknown as D1Database
      await expect(createD1RefundStore(database).refund(command())).rejects.toBe(original)
      expect(calls).toBe(5)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it('拒绝事件跨订单或跨支付商，不能修改真实账务', async () => {
    const h = await setup()
    try {
      const input = command('bad', 'bad')
      input.event!.orderId = 'other'
      await expect(h.store.refund(input)).rejects.toThrow(/does not match/)
      input.event!.orderId = seed.orderId
      input.event!.provider = 'stripe'
      await expect(h.store.refund(input)).rejects.toThrow(/does not match/)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it('退款支付号优先于初始订单号', async () => {
    const h = await setup()
    try {
      expect(await h.store.findOrder('mock', { kind: 'refunded', eventId: 'e', eventType: 'refunded', orderId: 'wrong', providerPaymentId: 'payment', refundAmountCents: 80, originalAmountCents: 100, refundId: 'r' })).toMatchObject({ id: 'order' })
    } finally { await h.close() }
  })
})
