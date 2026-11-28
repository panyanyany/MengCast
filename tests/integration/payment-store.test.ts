import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import type { PaymentCommit } from '../../src/server/payments/fulfillment-store'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
const paid: PaidEvent = { kind: 'paid', eventId: 'payment', eventType: 'paid', orderId: seed.orderId,
  providerOrderId: 'provider-order', providerPaymentId: 'provider-payment', paidAmount: '1.00', paidCurrency: 'USD', paidAmountCents: 100 }
/** 测试只提交已决定的领域命令；金额和商品政策由公共业务入口负责。 */
function command(eventId = 'payment'): Extract<PaymentCommit, { kind: 'payment' }> {
  return { kind: 'payment', accountIds: [seed.userId], ledger: { userId: seed.userId, delta: 10, reason: 'purchase', refId: seed.orderId, idempotencyKey: `order:${seed.orderId}` },
    order: { id: seed.orderId, mode: 'paid', event: paid, now },
    event: { provider: 'mock', eventId, eventType: 'paid', orderId: seed.orderId, status: 'processed', error: null, payload: 'x'.repeat(20001), now } }
}

for (const backend of ['d1', 'postgres'] as const satisfies readonly BusinessBackend[]) {
  describe(`付款持久化 ${backend}`, () => {
    /** 每个断言拥有独立真实数据库，不共享业务状态或模拟账务执行器。 */
    async function setup() {
      const harness = await createBusinessHarness(backend)
      await harness.seed(seed)
      const store = createPaymentStore(harness.d1 ? { backend: 'd1', database: harness.d1 } : { backend: 'postgres', pool: harness.pool! })
      return { ...harness, store }
    }
    it('订单末尾约束失败时事件、余额、流水和批次全部回滚', async () => {
      const h = await setup()
      try {
        if (backend === 'd1') await h.database.execute("CREATE TRIGGER reject_paid BEFORE UPDATE ON orders WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT, 'unknown_payment_constraint'); END")
        else await h.database.execute("ALTER TABLE orders ADD CONSTRAINT unknown_payment_constraint CHECK(status <> 'paid')")
        await expect(h.store.commit(command())).rejects.toThrow(/unknown_payment_constraint/)
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'pending' })
        expect(await h.store.seen('mock', 'payment')).toBeNull()
      } finally { await h.close() }
    })
    it('付款事件、积分、原始金额及订单一起落库，载荷受长度限制', async () => {
      const h = await setup()
      try {
        expect(await h.store.commit(command())).toEqual({ orderChanges: 1, eventChanges: 1 })
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
        expect(await h.store.findPaidOrder('mock', 'provider-payment')).toMatchObject({ id: 'order', paid_amount_cents: 100, paid_currency: 'USD', provider_order_id: 'provider-order' })
        const row = await h.database.first<{ payload: string }>('SELECT payload FROM payment_events')
        expect(row!.payload.length).toBeLessThanOrEqual(20000)
      } finally { await h.close() }
    })
    it('mismatch保留pending且不入账；失败事件可重试', async () => {
      const h = await setup()
      try {
        const input = command()
        await h.store.recordFailure({ ...input.event, status: 'failed', error: 'interrupted' })
        expect(await h.store.seen('mock', 'payment')).toBe('failed')
        const mismatch: Extract<PaymentCommit, { kind: 'mismatch' }> = { kind: 'mismatch', accountIds: input.accountIds,
          order: { ...input.order, mode: 'mismatch' }, event: { ...input.event, status: 'mismatch' } }
        expect(await h.store.commit(mismatch)).toEqual({ orderChanges: 1, eventChanges: 1 })
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, order: 'pending' })
        expect(await h.store.seen('mock', 'payment')).toBe('mismatch')
      } finally { await h.close() }
    })
    it('无账户事件原子记录、失败重试和成功冲突不覆盖', async () => {
      const h = await setup()
      try {
        const input: PaymentCommit = { kind: 'event', accountIds: [], event: { ...command().event, orderId: null, status: 'orphan' } }
        await h.store.recordFailure({ ...input.event, status: 'failed', error: 'interrupted' })
        expect(await h.store.commit(input)).toEqual({ orderChanges: 0, eventChanges: 1 })
        expect(await h.store.seen('mock', 'payment')).toBe('orphan')
        await expect(h.store.commit({ ...input, event: { ...input.event, status: 'ignored' } })).rejects.toThrow()
        await h.store.recordFailure({ ...input.event, status: 'failed', error: 'late failure' })
        expect(await h.store.seen('mock', 'payment')).toBe('orphan')
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      } finally { await h.close() }
    })
    it('重复流水使新事件回滚，不能因原生唯一冲突再次增加余额', async () => {
      const h = await setup()
      try {
        await h.store.commit(command())
        const replay = command('second-event')
        await expect(h.store.commit(replay)).rejects.toThrow()
        expect(await h.store.seen('mock', 'second-event')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10, order: 'paid' })
      } finally { await h.close() }
    })
  })
}

it('PostgreSQL回滚失败仍保留付款原异常身份和堆栈，并丢弃连接', async () => {
  const failure = new Error('payment transaction failure'), rollback = new Error('rollback failure')
  const stack = failure.stack
  const release = vi.fn()
  const query = vi.fn(async (sql: string) => {
    if (sql === 'BEGIN') return { rows: [], rowCount: 0 }
    if (sql === 'ROLLBACK') throw rollback
    throw failure
  })
  const pool = { connect: async () => ({ query, release }) } as unknown as Pool
  const store = createPaymentStore({ backend: 'postgres', pool })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expect(store.commit(command())).rejects.toBe(failure)
    expect(failure.stack).toBe(stack)
    expect(release).toHaveBeenCalledWith(true)
    expect(log).toHaveBeenCalledWith('PostgreSQL rollback failed', expect.objectContaining({ stage: 'query', callElapsedMs: expect.any(Number) }))
  } finally { log.mockRestore() }
})
