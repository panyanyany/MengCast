import { processWorkersPaymentEvent } from '../../src/server/platform/workers-payment-events'
import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { processPaymentEvent, type PaymentEventDependencies } from '../../src/server/orders'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import type { SubscriptionEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const event: SubscriptionEvent = { kind: 'subscription', eventId: 'state', eventType: 'updated', orderId: 'original', providerCustomerId: null, productId: null, site: null, providerSubscriptionId: 'remote', occurredAt: '2026-10-27T00:00:00.000Z', status: 'active', cancelAtPeriodEnd: true, periodStart: '2026-10-01T00:00:00.000Z', periodEnd: '2026-11-01T12:00:00.000Z' }
/** 公共入口使用真实账户、订阅及账务；D1 保留 Env 入口以覆盖旧调用方。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,state_at,created_at,updated_at)
    VALUES ('sub','buyer','mock','remote','starter','month',10,100,'USD','active','original','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',1,'2026-10-26T00:00:00.000Z','2026-10-01','2026-10-01')`)
  const tx = backend === 'd1' ? createD1CreditTransactions(h.d1!) : createPostgresCreditTransactions(h.pool!)
  await tx.execute({ accountIds: ['buyer'], steps: [{ kind: 'ledger', entry: { userId: 'buyer', delta: 10, reason: 'subscription', refId: 'original', idempotencyKey: 'order:original', expiresAt: '2026-11-01T00:00:00.000Z' } }] })
  const store = backend === 'd1' ? createPaymentStore({ backend, database: h.d1! }) : createPaymentStore({ backend, pool: h.pool! })
  const deps: PaymentEventDependencies = { store, siteDomain: 'example.com', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid: async () => { throw new Error('状态事件不能通知付款') } }
  return { ...h, store, deps, run: (input = event) => backend === 'd1'
    ? processWorkersPaymentEvent({ DB: h.d1!, KV: h.kv } as unknown as Env, 'mock', input, '{"state":true}')
    : processPaymentEvent(deps, 'mock', input, '{"state":true}') }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 真实状态事件入口`, () => {
  it('事件写入失败不能留下订阅状态或批次变动', async () => {
    const h = await setup(backend)
    try {
      if (backend === 'd1') await h.database.execute("CREATE TRIGGER reject_state BEFORE INSERT ON payment_events WHEN NEW.status='processed' BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: reject_state'); END")
      else await h.database.execute("ALTER TABLE payment_events ADD CONSTRAINT reject_state CHECK(status<>'processed')")
      await expect(h.run()).rejects.toThrow()
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ cancel_at_period_end: 0, current_period_end: '2026-11-01T00:00:00.000Z' })
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: '2026-11-01T00:00:00.000Z' })
      expect(await h.store.seen('mock', 'state')).toBe('failed')
    } finally { await h.close() }
  })
  it('正常校正、无时间水位、乱序、重放及缺失订阅均经原子事件入口', async () => {
    const h = await setup(backend)
    try {
      expect(await h.run()).toMatchObject({ status: 'processed', orderId: 'original' })
      expect(await h.run()).toMatchObject({ status: 'duplicate' })
      expect(await h.run({ ...event, eventId: 'old', occurredAt: '2026-10-25', status: 'canceled' })).toMatchObject({ status: 'ignored' })
      expect(await h.run({ ...event, eventId: 'no-time', occurredAt: 'invalid', cancelAtPeriodEnd: false })).toMatchObject({ status: 'processed' })
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ status: 'active', state_at: event.occurredAt, cancel_at_period_end: 0 })
      expect(await h.run({ ...event, eventId: 'missing', providerSubscriptionId: 'absent', site: 'other.example' })).toMatchObject({ status: 'ignored', note: 'subscription of another site: other.example' })
      expect(await h.store.seen('mock', 'missing')).toBe('ignored')
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it.each(['watermark', 'cursor'])( '提交前真实并发推进后重新规划：%s', async change => {
    const h = await setup(backend)
    const blocker = await h.pool?.connect()
    let pending: ReturnType<typeof h.run> | undefined
    const patch = change === 'watermark' ? "state_at='2026-10-28T00:00:00.000Z',cancel_at_period_end=0,current_period_end='2026-11-01T12:00:00.000Z'" : 'grants_done=2'
    try {
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        let first = true
        h.d1!.batch = async statements => {
          if (first) { first = false; await h.database.execute(`UPDATE subscriptions SET ${patch} WHERE id='sub'`) }
          return batch(statements)
        }
        pending = h.run()
      } else {
        await blocker!.query('BEGIN')
        await blocker!.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
        const pid = (await blocker!.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        pending = h.run()
        let waiting = false
        for (let i = 0; i < 100 && !waiting; i++) {
          waiting = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
        }
        expect(waiting).toBe(true)
        await blocker!.query(`UPDATE subscriptions SET ${patch} WHERE id='sub'`)
        await blocker!.query('COMMIT')
      }
      expect(await pending).toMatchObject({ status: change === 'watermark' ? 'ignored' : 'processed' })
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ grants_done: change === 'cursor' ? 2 : 1, cancel_at_period_end: change === 'cursor' ? 1 : 0 })
      if (change === 'watermark') expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: '2026-11-01T00:00:00.000Z' })
      expect(await h.store.seen('mock', 'state')).toBe(change === 'watermark' ? 'ignored' : 'processed')
    } finally { if (blocker) { await blocker.query('ROLLBACK'); blocker.release() }; if (pending) await pending.catch(() => {}); await h.close() }
  })
  it('未知批次约束和失败记录故障仍保留原异常与堆栈', async () => {
    const h = await setup(backend)
    try {
      if (backend === 'd1') {
        await h.database.execute("CREATE TRIGGER reject_align BEFORE UPDATE ON credit_grants BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: reject_align'); END")
        await h.database.execute("CREATE TRIGGER reject_failure BEFORE INSERT ON payment_events WHEN NEW.status='failed' BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: reject_failure'); END")
      } else {
        await h.database.execute("ALTER TABLE credit_grants ADD CONSTRAINT reject_align CHECK(expires_at='2026-11-01T00:00:00.000Z')")
        await h.database.execute("ALTER TABLE payment_events ADD CONSTRAINT reject_failure CHECK(status<>'failed')")
      }
      const error = await h.run().then(() => null, (e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('reject_align')
      expect((error as Error).stack).toBeTruthy()
      expect(await h.store.seen('mock', 'state')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ cancel_at_period_end: 0 })
    } finally { await h.close() }
  })

  it('显式原生依赖按商品映射换套餐，同事件竞争只应用一次', async () => {
    const h = await setup(backend)
    try {
      h.deps.expectedProductId = (_, id) => id === 'yearly' ? 'annual-product' : null
      const input = { ...event, productId: 'annual-product' }
      const results = await Promise.all([1, 2].map(() => processPaymentEvent(h.deps, 'mock', input, '{}')))
      expect(results.map(result => result.status).sort()).toEqual(['duplicate', 'processed'])
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ plan_id: 'yearly', interval: 'year', credits_per_month: 60, amount_cents: 14900 })
      expect(await h.database.query('SELECT * FROM payment_events')).toHaveLength(1)
    } finally { await h.close() }
  })

})
