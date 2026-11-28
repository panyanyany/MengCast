import { describe, expect, it, vi } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { processPaymentEvent, type PaymentEventDependencies } from '../../src/server/orders'
import type { PaidEvent, PaymentEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'order', generationId: 'generation' }
const failed: PaymentEvent = { kind: 'failed', eventId: 'failure', eventType: 'payment.failed', orderId: 'order' }
const paid: PaidEvent = { kind: 'paid', eventId: 'payment', eventType: 'paid', orderId: 'order', providerOrderId: null, providerPaymentId: 'payment', paidAmount: '1', paidCurrency: 'USD', paidAmountCents: 100 }
for (const backend of ['d1', 'postgres'] as const) describe(`失败及忽略事件 ${backend}`, () => {
  /** 独占真实数据库；付款必须经过公共事件入口，不直接修改余额。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    await h.seed(seed)
    const dependencies: PaymentEventDependencies = {
      store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'example.com', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: vi.fn(async () => {}),
    }
    return { ...h, dependencies, run: (event: PaymentEvent = failed, payload = '{}') => processPaymentEvent(dependencies, 'mock', event, payload) }
  }
  it('忽略事件无需账户，缺失订单保留说明及截断后的原始正文', async () => {
    const h = await setup()
    try {
      expect(await h.run({ kind: 'ignored', eventId: 'ignored', eventType: 'unknown' }, 'x'.repeat(21000))).toMatchObject({ status: 'ignored', note: 'unhandled event type' })
      expect(await h.run({ ...failed, orderId: 'missing' })).toMatchObject({ status: 'ignored', note: 'order not found' })
      const rows = await h.database.query<{ error: string; payload: string }>('SELECT error,payload FROM payment_events ORDER BY event_id')
      expect(rows.map((r) => r.error)).toEqual(['order not found', 'unhandled event type'])
      expect(rows[1].payload).toHaveLength(20000)
      expect(h.dependencies.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it.each(['pending', 'paid', 'refunded', 'failed'])('仅pending改失败，原状态%s登记完成并拒绝重复', async (status) => {
    const h = await setup()
    try {
      await h.database.execute(`UPDATE orders SET status='${status}'`)
      expect(await h.run()).toMatchObject({ status: 'processed', orderId: 'order' })
      expect(await h.dependencies.store.seen('mock', 'failure')).toBe('processed')
      expect(await h.run()).toMatchObject({ status: 'duplicate' })
      expect(await h.read(seed)).toMatchObject({ order: status === 'pending' ? 'failed' : status, balance: 0, ledger: 0, grants: 0 })
      expect(h.dependencies.notifyPaid).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
  it.each(['check', 'unique'])('事件末尾真实%s失败回滚状态且诊断失败保留原对象堆栈，恢复后可重试', async (kind) => {
    const h = await setup()
    try {
      if (kind === 'check') await h.database.execute(h.d1
        ? "CREATE TRIGGER reject_outcome BEFORE INSERT ON payment_events WHEN NEW.status='processed' BEGIN SELECT RAISE(ABORT,'outcome_check'); END"
        : "ALTER TABLE payment_events ADD CONSTRAINT outcome_check CHECK(status <> 'processed')")
      else {
        await h.database.execute("INSERT INTO payment_events(id,provider,event_id,event_type,status,payload,created_at) VALUES ('prior','mock','prior','payment.failed','processed','{}','now')")
        await h.database.execute('CREATE UNIQUE INDEX outcome_unique ON payment_events(event_type)')
      }
      const commit = h.dependencies.store.commit.bind(h.dependencies.store)
      let original: unknown
      const fail = h.dependencies.store.failPendingOrder.bind(h.dependencies.store)
      h.dependencies.store.failPendingOrder = async (command) => { try { return await fail(command) } catch (error) { original = error; throw error } }
      h.dependencies.store.recordFailure = async () => { throw new Error('diagnostic unavailable') }
      await expect(h.run()).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain(kind === 'check' ? 'outcome_check' : backend === 'd1' ? 'payment_events.event_type' : 'outcome_unique')
      expect(await h.read(seed)).toMatchObject({ order: 'pending', balance: 0 })
      expect(await h.dependencies.store.seen('mock', 'failure')).toBeNull()
      await h.database.execute(kind === 'unique' ? 'DROP INDEX outcome_unique' : h.d1 ? 'DROP TRIGGER reject_outcome' : 'ALTER TABLE payment_events DROP CONSTRAINT outcome_check')
      await commit({ kind: 'event', accountIds: [], event: { provider: 'mock', eventId: 'failure', eventType: 'payment.failed', orderId: null, status: 'failed', error: 'retry', payload: '{}', now: 'now' } })
      expect(await h.run()).toMatchObject({ status: 'processed' })
      expect(await h.dependencies.store.seen('mock', 'failure')).toBe('processed')
    } finally { await h.close() }
  })
  it.each(['failureFirst', 'paymentFirst'])('真实付款与失败交错%s仍只购买一次', async (order) => {
    const h = await setup()
    try {
      const commit = h.dependencies.store.commit.bind(h.dependencies.store)
      let release!: () => void
      const committed = new Promise<void>((resolve) => { release = resolve })
      const fail = h.dependencies.store.failPendingOrder.bind(h.dependencies.store)
      h.dependencies.store.failPendingOrder = async (command) => {
        if (order === 'paymentFirst') await committed
        await fail(command)
        release()
      }
      h.dependencies.store.commit = async (command) => {
        if (order === 'failureFirst') await committed
        const result = await commit(command)
        release()
        return result
      }
      await Promise.all([h.run(), h.run(paid)])
      expect(await h.read(seed)).toMatchObject({ order: 'paid', balance: 10, ledger: 10, grants: 10 })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
    } finally { await h.close() }
  })
  it('账户及事件订单身份必须一致，陈旧所有者不能改变订单或写事件', async () => {
    const h = await setup()
    try {
      const event = { provider: 'mock' as const, eventId: 'failure', eventType: 'payment.failed', orderId: 'order', status: 'processed' as const, error: null, payload: '{}', now: 'now' }
      await expect(h.dependencies.store.failPendingOrder({ order: { id: 'other', user_id: 'buyer', provider: 'mock' }, event })).rejects.toThrow('identity mismatch')
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','now')")
      await expect(h.dependencies.store.failPendingOrder({ order: { id: 'order', user_id: 'other', provider: 'mock' }, event })).rejects.toThrow()
      expect(await h.read(seed)).toMatchObject({ order: 'pending', balance: 0 })
      expect(await h.dependencies.store.seen('mock', 'failure')).toBeNull()
    } finally { await h.close() }
  })
  it('未知真实唯一约束不能借另一成功读取吞掉，原始异常优先于诊断失败', async () => {
    const h = await setup()
    try {
      await h.database.execute("INSERT INTO payment_events(id,provider,event_id,event_type,status,payload,created_at) VALUES ('prior','mock','prior','payment.failed','processed','{}','now')")
      await h.database.execute('CREATE UNIQUE INDEX outcome_unique ON payment_events(event_type)')
      h.dependencies.store.seen = vi.fn().mockResolvedValueOnce(null).mockResolvedValue('processed')
      h.dependencies.store.recordFailure = async () => { throw new Error('diagnostic unavailable') }
      const fail = h.dependencies.store.failPendingOrder.bind(h.dependencies.store)
      let original: unknown
      h.dependencies.store.failPendingOrder = async (command) => { try { await fail(command) } catch (error) { original = error; throw error } }
      await expect(h.run()).rejects.toSatisfy((error: unknown) => error === original)
      expect(h.dependencies.store.seen).toHaveBeenCalledTimes(1)
      expect(original).toBeInstanceOf(Error)
      expect(await h.read(seed)).toMatchObject({ order: 'pending', balance: 0 })
    } finally { await h.close() }
  })
  it('精确事件唯一冲突的完成探测失败仍抛出原约束对象', async () => {
    const h = await setup()
    try {
      await h.run()
      h.dependencies.store.seen = vi.fn().mockResolvedValueOnce(null).mockRejectedValue(new Error('probe unavailable'))
      const fail = h.dependencies.store.failPendingOrder.bind(h.dependencies.store)
      let original: unknown
      h.dependencies.store.failPendingOrder = async (command) => { try { await fail(command) } catch (error) { original = error; throw error } }
      await expect(h.run()).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain('payment_events')
      expect(await h.read(seed)).toMatchObject({ order: 'failed', balance: 0 })
    } finally { await h.close() }
  })
  it('多个失败通知与真实付款无编排并发，最终付款及唯一购买均保留', async () => {
    const h = await setup()
    try {
      await Promise.all([h.run(), h.run({ ...failed, eventId: 'failure2' }), h.run(paid), h.run({ ...paid, eventId: 'payment2' })])
      expect(await h.read(seed)).toMatchObject({ order: 'paid', balance: 10, ledger: 10, grants: 10 })
      expect(h.dependencies.notifyPaid).toHaveBeenCalledTimes(1)
      expect(await h.dependencies.store.seen('mock', 'failure')).toBe('processed')
      expect(await h.dependencies.store.seen('mock', 'failure2')).toBe('processed')
    } finally { await h.close() }
  })
  it('并发同事件只有一个处理，其余由精确事件唯一约束证明重复', async () => {
    const h = await setup()
    try {
      const result = await Promise.all([h.run(), h.run(), h.run()])
      expect(result.filter((r) => r.status === 'processed')).toHaveLength(1)
      expect(result.filter((r) => r.status === 'duplicate')).toHaveLength(2)
    } finally { await h.close() }
  })
})
