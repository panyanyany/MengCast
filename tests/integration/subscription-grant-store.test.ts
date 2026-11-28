import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { planSubscriptionGrant } from '../../src/server/subscription-grant-policy'
import { SubscriptionGrantConflictError, type SubscriptionGrantCommand } from '../../src/server/payments/fulfillment-store'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
/** 年付当期的首月已结算，下一月份由真实补发能力处理。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,next_grant_at,created_at,updated_at) VALUES ('sub','buyer','mock','remote','starter','year',10,100,'USD','active','original','2026-09-01T00:00:00.000Z','2027-09-01T00:00:00.000Z',1,'2026-10-01T00:00:00.000Z','2026-09-01','2026-09-01')")
  await h.database.execute("UPDATE orders SET status='paid',subscription_id='sub' WHERE id='original'")
  const store = backend === 'd1' ? createPaymentStore({ backend, database: h.d1! }) : createPaymentStore({ backend, pool: h.pool! })
  const expected = (await store.findGrantContext('sub'))!
  const plan = planSubscriptionGrant(expected.subscription, expected.order?.status ?? null, now)
  if (plan.kind === 'notDue') throw new Error('Fixture must be due')
  const command: SubscriptionGrantCommand = { expected, plan, now }
  return { ...h, store, command }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 原生月度补发`, () => {
  it('真实月度账务、订单累计与游标原子推进，不写支付事件', async () => {
    const h = await setup(backend)
    try {
      expect(await h.store.scanDueSubscriptions(now, 'buyer')).toEqual(['sub'])
      expect(await h.store.scanDueSubscriptions(now, 'other')).toEqual([])
      await h.store.grantSubscriptionMonth(h.command)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect((await h.store.findGrantContext('sub'))?.subscription).toMatchObject({ grants_done: 2, next_grant_at: '2026-11-01T00:00:00.000Z' })
      expect((await h.store.findGrantContext('sub'))?.order?.credits).toBe(20)
      expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
    } finally { await h.close() }
  })
  it('扫描只列身份且最多 50，未到期或未知订阅不产生资格', async () => {
    const h = await setup(backend)
    try {
      const rows = Array.from({ length: 52 }, (_, i) => `('candidate${i}')`).join(',')
      await h.database.execute(`WITH ids(id) AS (VALUES ${rows}) INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,next_grant_at,created_at,updated_at)
        SELECT id,'buyer','mock',id,'starter','year',10,100,'USD','canceled','2026-10-01T00:00:00.000Z','2026-09-01','2026-09-01' FROM ids`)
      expect(await h.store.scanDueSubscriptions(now)).toHaveLength(50)
      expect(await h.store.scanDueSubscriptions('2026-09-01')).toEqual([])
      expect(await h.store.findGrantContext('missing')).toBeNull()
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
  it.each(['skip', 'stop', 'missing'] as const)('无账务的游标动作 %s', async mode => {
    const h = await setup(backend)
    try {
      if (mode === 'stop') await h.database.execute("UPDATE subscriptions SET status='canceled'")
      if (mode === 'missing') await h.database.execute("UPDATE subscriptions SET current_order_id='absent'")
      const expected = (await h.store.findGrantContext('sub'))!
      const later = mode === 'skip' ? '2026-12-02T00:00:00.000Z' : now
      const plan = planSubscriptionGrant(expected.subscription, expected.order?.status ?? null, later)
      if (plan.kind === 'notDue') throw new Error('Fixture must be due')
      await h.store.grantSubscriptionMonth({ expected, plan, now: later })
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      const sub = (await h.store.findGrantContext('sub'))!.subscription
      expect(sub.grants_done).toBe(mode === 'skip' ? 2 : 1)
      expect(sub.next_grant_at).toBe(mode === 'skip' ? '2026-11-01T00:00:00.000Z' : null)
    } finally { await h.close() }
  })
  it('订单不存在证明失效时也拒绝清空旧游标', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE subscriptions SET current_order_id='absent'")
      const expected = (await h.store.findGrantContext('sub'))!
      await h.database.execute("INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,subscription_id,created_at,updated_at) VALUES ('absent','buyer','mock','starter',10,100,'USD','paid','sub','2026-10-01','2026-10-01')")
      await expect(h.store.grantSubscriptionMonth({ expected, plan: { kind: 'stop', nextGrantAt: null }, now })).rejects.toBeInstanceOf(SubscriptionGrantConflictError)
      expect((await h.store.findGrantContext('sub'))?.subscription.next_grant_at).toBe(expected.subscription.next_grant_at)
      expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
    } finally { await h.close() }
  })
  it('相同游标并发只入账一次，另一提交必须重读', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.allSettled([h.store.grantSubscriptionMonth(h.command), h.store.grantSubscriptionMonth(h.command)])
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: expect.any(SubscriptionGrantConflictError) })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it('实际退款结案后旧补发快照不能继续入账', async () => {
    const h = await setup(backend)
    try {
      const refunds = backend === 'd1' ? createD1RefundStore(h.d1!) : createPostgresRefundStore(h.pool!)
      await refunds.refund({ orderId: 'original', now, refund: { refundKey: 'actual', amountCents: null, note: 'refund' } })
      await expect(h.store.grantSubscriptionMonth(h.command)).rejects.toBeInstanceOf(SubscriptionGrantConflictError)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'refunded' })
      expect((await h.store.findGrantContext('sub'))?.subscription.grants_done).toBe(1)
    } finally { await h.close() }
  })
  it.each(['owner', 'provider', 'subscription', 'key', 'delta', 'cursor', 'account', 'ref', 'reason'])(
    '拒绝伪造身份或账务 %s', async field => {
      const h = await setup(backend)
      try {
        const { expected, plan } = h.command
        if (field === 'owner') expected.order!.user_id = 'other'
        if (field === 'provider') expected.order!.provider = 'stripe'
        if (field === 'subscription') expected.order!.subscription_id = 'other'
        if (plan.kind !== 'grantValid') throw new Error('Fixture must grant')
        if (field === 'key') plan.ledger.idempotencyKey = 'wrong'
        if (field === 'delta') plan.ledger.delta++
        if (field === 'cursor') plan.grantsDone++
        if (field === 'account') plan.ledger.userId = 'other'
        if (field === 'ref') plan.ledger.refId = 'wrong'
        if (field === 'reason') plan.ledger.reason = 'purchase'
        await expect(h.store.grantSubscriptionMonth(h.command)).rejects.toThrow(/mismatch/)
        expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
      } finally { await h.close() }
    })
  it.each(['cursor', 'order', 'unique'] as const)('未知尾写故障全回滚 %s', async fault => {
    const h = await setup(backend)
    try {
      if (fault === 'unique') await h.database.execute('CREATE UNIQUE INDEX grant_unique_failure ON credit_ledger(reason)')
      if (fault === 'unique') {
        await h.store.grantSubscriptionMonth(h.command)
        h.command.expected = (await h.store.findGrantContext('sub'))!
        const later = '2026-11-02T00:00:00.000Z'
        const plan = planSubscriptionGrant(h.command.expected.subscription, 'paid', later)
        if (plan.kind === 'notDue') throw new Error('Fixture must be due')
        h.command.plan = plan; h.command.now = later
      } else if (backend === 'd1') {
        await h.database.execute(`CREATE TRIGGER grant_tail_failure BEFORE UPDATE ON ${fault === 'cursor' ? 'subscriptions' : 'orders'} BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: grant_tail_failure'); END`)
      } else await h.database.execute(`ALTER TABLE ${fault === 'cursor' ? 'subscriptions' : 'orders'} ADD CONSTRAINT grant_tail_failure CHECK (${fault === 'cursor' ? 'grants_done=1' : 'credits=10'})`)
      let original: unknown
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async statements => { try { return await batch(statements) } catch (error) { original = error; throw error } }
      }
      const error = await h.store.grantSubscriptionMonth(h.command).then(() => null, (error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(SubscriptionGrantConflictError)
      if (backend === 'd1') expect(error).toBe(original)
      else expect(error).toMatchObject({ code: fault === 'unique' ? '23505' : '23514' })
      expect((error as Error).stack).toBeTruthy()
      expect(await h.read(seed)).toMatchObject({ balance: fault === 'unique' ? 10 : 0, ledger: fault === 'unique' ? 10 : 0, grants: fault === 'unique' ? 10 : 0 })
      expect(await h.store.findGrantContext('sub')).toEqual(h.command.expected)
      expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
      if (backend === 'd1') expect(await h.database.query('SELECT * FROM subscription_guard')).toEqual([])
    } finally { await h.close() }
  })
  it.each([['subscriptions', "status='canceled'"], ['subscriptions', "current_period_end='2028-01-01'"],
    ['subscriptions', "current_order_id='absent'"], ['orders', 'credits=20']])(
    '实际账户锁等待或 batch 前推进资格拒绝陈旧提交 %s %s', async (table, patch) => {
      const h = await setup(backend), blocker = await h.pool?.connect()
      let pending: Promise<unknown> | undefined
      try {
        if (backend === 'd1') {
          const batch = h.d1!.batch.bind(h.d1!)
          h.d1!.batch = async statements => { await h.database.execute(`UPDATE ${table} SET ${patch}`); return batch(statements) }
          pending = h.store.grantSubscriptionMonth(h.command).then(() => null, (error: unknown) => error)
        } else {
          await blocker!.query('BEGIN')
          await blocker!.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
          const pid = (await blocker!.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
          pending = h.store.grantSubscriptionMonth(h.command).then(() => null, (error: unknown) => error)
          let waiting = false
          for (let i = 0; i < 100 && !waiting; i++) {
            waiting = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0
            if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
          }
          expect(waiting).toBe(true)
          await blocker!.query(`UPDATE ${table} SET ${patch}`)
          await blocker!.query('COMMIT')
        }
        expect(await pending).toBeInstanceOf(SubscriptionGrantConflictError)
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
        expect(await h.database.query('SELECT * FROM credit_ledger')).toEqual([])
        if (backend === 'd1') expect(await h.database.query('SELECT * FROM subscription_guard')).toEqual([])
      } finally { if (blocker) { await blocker.query('ROLLBACK'); blocker.release() }; if (pending) await pending; await h.close() }
    })

})
