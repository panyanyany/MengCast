import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { grantDueSubscriptions } from '../../src/server/platform/workers-subscriptions'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const now = Date.parse('2026-10-27T00:00:00.000Z')
/** 每个入口测试使用真实独立数据库，首月已发但账务不在本测试中重造。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute("INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,next_grant_at,created_at,updated_at) VALUES ('sub','buyer','mock','remote','starter','year',10,100,'USD','active','original','2026-09-01T00:00:00.000Z','2027-09-01T00:00:00.000Z',1,'2026-10-01T00:00:00.000Z','2026-09-01','2026-09-01')")
  await h.database.execute("UPDATE orders SET status='paid',subscription_id='sub' WHERE id='original'")
  const store = backend === 'd1' ? createPaymentStore({ backend, database: h.d1! }) : createPaymentStore({ backend, pool: h.pool! })
  return { ...h, store }
}

it('旧 Env 入口预读后真实取消，不能继续补发', async () => {
  const h = await setup('d1')
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    let first = true
    h.d1!.batch = async statements => {
      if (first) { first = false; await h.database.execute("UPDATE subscriptions SET status='canceled'") }
      return batch(statements)
    }
    await grantDueSubscriptions({ DB: h.d1! } as Env, { now })
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    expect((await h.store.findGrantContext('sub'))?.subscription).toMatchObject({ status: 'canceled', grants_done: 1, next_grant_at: null })
  } finally { await h.close() }
})

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 共用补发入口`, () => {
  it('有效月入账一次，重跑及并发不重复', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all([grantDueSubscriptions({ store: h.store }, { now }), grantDueSubscriptions({ store: h.store }, { now })])
      expect(results.reduce((n, r) => n + r.granted, 0)).toBe(1)
      expect(await grantDueSubscriptions({ store: h.store }, { now })).toEqual({ checked: 0, granted: 0 })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect((await h.store.findGrantContext('sub'))?.subscription.grants_done).toBe(2)
      expect(await h.database.query('SELECT * FROM payment_events')).toEqual([])
    } finally { await h.close() }
  })
  it('停机跨月只补仍有效的月份，过期月份只推进', async () => {
    const h = await setup(backend)
    try {
      expect(await grantDueSubscriptions({ store: h.store }, { now: Date.parse('2026-12-02') })).toEqual({ checked: 1, granted: 1 })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect((await h.store.findGrantContext('sub'))?.subscription).toMatchObject({ grants_done: 4, next_grant_at: '2027-01-01T00:00:00.000Z' })
      const rows = await h.database.query<{ idempotency_key: string }>('SELECT idempotency_key FROM credit_ledger')
      expect(rows.map(r => r.idempotency_key)).toEqual(['subscription_grant:original:3'])
    } finally { await h.close() }
  })
  it('用户范围不跨账户，未来及缺失当期订单不补发', async () => {
    const h = await setup(backend)
    try {
      expect(await grantDueSubscriptions({ store: h.store }, { now, userId: 'other' })).toEqual({ checked: 0, granted: 0 })
      expect(await grantDueSubscriptions({ store: h.store }, { now: Date.parse('2026-09-02'), userId: 'buyer' })).toEqual({ checked: 0, granted: 0 })
      await h.database.execute("UPDATE subscriptions SET current_order_id='missing'")
      expect(await grantDueSubscriptions({ store: h.store }, { now, userId: 'buyer' })).toEqual({ checked: 1, granted: 0 })
      expect((await h.store.findGrantContext('sub'))?.subscription.next_grant_at).toBeNull()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await h.close() }
  })
  it.each(['cursor', 'unique'] as const)('未知 %s 约束原错抛出且整笔回滚', async fault => {
    const h = await setup(backend)
    try {
      if (fault === 'unique') {
        await grantDueSubscriptions({ store: h.store }, { now })
        await h.database.execute('CREATE UNIQUE INDEX entry_unknown_unique ON credit_ledger(reason)')
      } else if (backend === 'd1') {
        await h.database.execute("CREATE TRIGGER entry_tail_failure BEFORE UPDATE ON subscriptions BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: entry_tail_failure'); END")
      } else await h.database.execute('ALTER TABLE subscriptions ADD CONSTRAINT entry_tail_failure CHECK (grants_done=1)')
      const before = await h.store.findGrantContext('sub')
      let original: unknown
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async statements => { try { return await batch(statements) } catch (error) { original = error; throw error } }
      }
      const error = await grantDueSubscriptions({ store: h.store }, { now: fault === 'unique' ? Date.parse('2026-11-02') : now }).then(() => null, (e: unknown) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).stack).toBeTruthy()
      if (backend === 'd1') expect(error).toBe(original)
      else expect(error).toMatchObject({ code: fault === 'unique' ? '23505' : '23514' })
      expect(await h.store.findGrantContext('sub')).toEqual(before)
      expect(await h.read(seed)).toMatchObject({ balance: fault === 'unique' ? 10 : 0, ledger: fault === 'unique' ? 10 : 0, grants: fault === 'unique' ? 10 : 0 })
    } finally { await h.close() }
  })
})

it.each(['refund', 'period', 'owner', 'delete'] as const)('D1 提交前真实竞争 %s 必须重读资格', async mode => {
  const h = await setup('d1')
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    let first = true
    h.d1!.batch = async statements => {
      if (first) {
        first = false
        if (mode === 'refund') {
          const { createD1RefundStore } = await import('../../src/server/platform/database/d1-refund-store')
          await createD1RefundStore(h.d1!).refund({ orderId: 'original', now: new Date(now).toISOString(), refund: { refundKey: 'race', amountCents: null, note: 'refund' } })
        }
        if (mode === 'period') await h.database.execute("UPDATE subscriptions SET current_period_start='2026-11-01T00:00:00.000Z',current_period_end='2027-11-01T00:00:00.000Z',next_grant_at='2026-12-01T00:00:00.000Z',grants_done=1")
        if (mode === 'owner') {
          await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('other','other@example.com','2026-01-01')")
          await h.database.execute("UPDATE subscriptions SET user_id='other'")
        }
        if (mode === 'delete') await h.database.execute("DELETE FROM subscriptions WHERE id='sub'")
      }
      return batch(statements)
    }
    const result = grantDueSubscriptions({ DB: h.d1! } as Env, { now, userId: 'buyer' })
    if (mode === 'owner') await expect(result).rejects.toThrow('Subscription grant owner changed')
    else expect(await result).toEqual({ checked: 1, granted: 0 })
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    const context = await h.store.findGrantContext('sub')
    if (mode === 'period') expect(context?.subscription).toMatchObject({ grants_done: 1, next_grant_at: '2026-12-01T00:00:00.000Z' })
    if (mode === 'refund') expect(context?.subscription.next_grant_at).toBeNull()
    if (mode === 'owner') expect(context?.subscription).toMatchObject({ user_id: 'other', grants_done: 1 })
    if (mode === 'delete') expect(context).toBeNull()
  } finally { await h.close() }
})

it('PG 真账户锁等待期间取消，共用入口重读后停发', async () => {
  const h = await setup('postgres')
  const blocker = await h.pool!.connect()
  let pending: ReturnType<typeof grantDueSubscriptions> | undefined
  try {
    await blocker.query('BEGIN')
    await blocker.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    pending = grantDueSubscriptions({ store: h.store }, { now })
    let waiting = false
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(waiting).toBe(true)
    await blocker.query("UPDATE subscriptions SET status='canceled'")
    await blocker.query('COMMIT')
    expect(await pending).toEqual({ checked: 1, granted: 0 })
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    expect((await h.store.findGrantContext('sub'))?.subscription).toMatchObject({ status: 'canceled', grants_done: 1, next_grant_at: null })
  } finally {
    await blocker.query('ROLLBACK'); blocker.release()
    if (pending) await pending
    await h.close()
  }
})

it('D1 连续三次真实快照冲突保留错误，不无限重试', async () => {
  const h = await setup('d1')
  try {
    const batch = h.d1!.batch.bind(h.d1!)
    let conflicts = 0
    h.d1!.batch = async statements => {
      conflicts++
      await h.database.execute(`UPDATE subscriptions SET updated_at='conflict-${conflicts}'`)
      return batch(statements)
    }
    await expect(grantDueSubscriptions({ store: h.store }, { now })).rejects.toMatchObject({ name: 'SubscriptionGrantConflictError', subscriptionId: 'sub' })
    expect(conflicts).toBe(3)
    expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    expect((await h.store.findGrantContext('sub'))?.subscription.grants_done).toBe(1)
  } finally { await h.close() }
})
