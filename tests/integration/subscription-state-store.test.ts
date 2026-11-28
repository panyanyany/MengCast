import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { planSubscriptionState } from '../../src/server/order-subscription-state-policy'
import { SubscriptionStateConflictError, type PaymentCommit } from '../../src/server/payments/fulfillment-store'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
/** 先用真实账务产生批次，再让同一期校正改变有效期。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed(seed)
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,state_at,created_at,updated_at)
    VALUES ('sub','buyer','mock','remote','starter','month',10,100,'USD','active','original','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',1,'2026-10-26T00:00:00.000Z','2026-10-01','2026-10-01')`)
  const transactions = backend === 'd1' ? createD1CreditTransactions(h.d1!) : createPostgresCreditTransactions(h.pool!)
  await transactions.execute({ accountIds: ['buyer'], steps: [{ kind: 'ledger', entry: {
    userId: 'buyer', delta: 10, reason: 'subscription', refId: 'original', idempotencyKey: 'order:original', expiresAt: '2026-11-01T00:00:00.000Z',
  } }] })
  const store = backend === 'd1' ? createPaymentStore({ backend, database: h.d1! }) : createPaymentStore({ backend, pool: h.pool! })
  const expected = (await store.findSubscription('mock', 'remote'))!
  const { command: state } = planSubscriptionState(expected, { kind: 'subscription', eventId: 'state', eventType: 'updated', orderId: 'original', providerCustomerId: null, productId: null, site: null, providerSubscriptionId: 'remote', occurredAt: now, status: 'active', cancelAtPeriodEnd: true, periodStart: expected.current_period_start, periodEnd: '2026-11-01T12:00:00.000Z' }, now, {})
  const command: Extract<PaymentCommit, { kind: 'state' }> = { kind: 'state', accountIds: ['buyer'], state, event: { provider: 'mock', eventId: 'state', eventType: 'updated', orderId: 'original', status: 'processed', error: null, payload: '{}', now } }
  return { ...h, store, command }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 原子订阅状态`, () => {
  it('状态、当期批次对齐与失败事件替换一起提交', async () => {
    const h = await setup(backend)
    try {
      await h.store.recordFailure({ ...h.command.event, status: 'failed' })
      expect(await h.store.commit(h.command)).toEqual({ orderChanges: 0, eventChanges: 1 })
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject({ ...h.command.state!.update, current_order_id: 'original', grants_done: 1 })
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: h.command.state!.alignment!.expiresAt })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.store.seen('mock', 'state')).toBe('processed')
    } finally { await h.close() }
  })
  it.each(['nullTime', 'stale'])( '无有效时间保留水位，旧事件只登记：%s', async mode => {
    const h = await setup(backend)
    try {
      if (mode === 'nullTime') h.command.state!.update!.state_at = null
      else { h.command.state!.update = null; h.command.state!.alignment = undefined; h.command.event.status = 'ignored' }
      await h.store.commit(h.command)
      const sub = await h.store.findSubscription('mock', 'remote')
      expect(sub?.state_at).toBe(h.command.state!.expected.state_at)
      expect(sub?.cancel_at_period_end).toBe(mode === 'stale' ? 0 : 1)
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: mode === 'stale' ? '2026-11-01T00:00:00.000Z' : h.command.state!.alignment!.expiresAt })
      expect(await h.store.seen('mock', 'state')).toBe(mode === 'stale' ? 'ignored' : 'processed')
    } finally { await h.close() }
  })
  it.each(['account', 'provider', 'order', 'subscription', 'alignmentOrder', 'period', 'staleAlignment'])(
    '拒绝错误归属或周期 %s', async field => {
      const h = await setup(backend)
      try {
        if (field === 'account') h.command.accountIds = []
        if (field === 'provider') h.command.event.provider = 'stripe'
        if (field === 'order') h.command.event.orderId = 'wrong'
        if (field === 'subscription') h.command.state!.alignment!.subscriptionId = 'wrong'
        if (field === 'alignmentOrder') h.command.state!.alignment!.orderId = 'wrong'
        if (field === 'period') h.command.state!.alignment!.periodEnd = 'wrong'
        if (field === 'staleAlignment') h.command.state!.update = null
        await expect(h.store.commit(h.command)).rejects.toThrow('Subscription state identity mismatch')
        expect(await h.store.seen('mock', 'state')).toBeNull()
        expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.state!.expected)
      } finally { await h.close() }
    })
  it.each(['event', 'alignment'])( '未知约束失败全回滚并保留原始诊断：%s', async fault => {
    const h = await setup(backend)
    try {
      if (fault === 'event') await h.store.commit({ kind: 'event', accountIds: [], event: h.command.event })
      else if (backend === 'd1') await h.database.execute("CREATE TRIGGER state_tail_failure BEFORE UPDATE ON credit_grants BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: state_tail_failure'); END")
      else await h.database.execute("ALTER TABLE credit_grants ADD CONSTRAINT state_tail_failure CHECK (expires_at='2026-11-01T00:00:00.000Z')")
      let original: unknown
      if (backend === 'd1') {
        const batch = h.d1!.batch.bind(h.d1!)
        h.d1!.batch = async statements => {
          try { return await batch(statements) } catch (error) { original = error; throw error }
        }
      }
      const error = await h.store.commit(h.command).then(() => null, (error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      if (backend === 'd1') expect(error).toBe(original)
      else expect(error).toMatchObject({ code: fault === 'event' ? '23505' : '23514' })
      expect((error as Error).stack).toBeTruthy()
      if (fault === 'alignment') expect(await h.store.seen('mock', 'state')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.state!.expected)
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: '2026-11-01T00:00:00.000Z' })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      if (backend === 'd1') expect(await h.database.query('SELECT * FROM subscription_guard')).toEqual([])
    } finally { await h.close() }
  })
  it.each(["state_at='2026-10-28T00:00:00.000Z'", "current_period_end='2027-01-01'", 'grants_done=2'].flatMap(patch => [[patch, false], [patch, true]] as const))(
    '实际锁等待或 batch 前输入推进使整批失败 %s，旧事件=%s', async (patch, stale) => {
      const h = await setup(backend)
      if (stale) { h.command.state!.update = null; h.command.state!.alignment = undefined; h.command.event.status = 'ignored' }
      const blocker = await h.pool?.connect()
      let pending: Promise<unknown> | undefined
      try {
        if (backend === 'd1') {
          const batch = h.d1!.batch.bind(h.d1!)
          h.d1!.batch = async statements => {
            await h.database.execute(`UPDATE subscriptions SET ${patch} WHERE id='sub'`)
            return batch(statements)
          }
          pending = h.store.commit(h.command).then(() => null, (error: unknown) => error)
        } else {
          await blocker!.query('BEGIN')
          await blocker!.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
          const pid = (await blocker!.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
          pending = h.store.commit(h.command).then(() => null, (error: unknown) => error)
          let waiting = false
          for (let i = 0; i < 100 && !waiting; i++) {
            waiting = (await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0
            if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
          }
          expect(waiting).toBe(true)
          await blocker!.query(`UPDATE subscriptions SET ${patch} WHERE id='sub'`)
          await blocker!.query('COMMIT')
        }
        expect(await pending).toBeInstanceOf(SubscriptionStateConflictError)
        expect(await h.store.seen('mock', 'state')).toBeNull()
        expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: '2026-11-01T00:00:00.000Z' })
        expect((await h.store.findSubscription('mock', 'remote'))?.cancel_at_period_end).toBe(0)
        if (backend === 'd1') expect(await h.database.query('SELECT * FROM subscription_guard')).toEqual([])
      } finally { if (blocker) { await blocker.query('ROLLBACK'); blocker.release() }; if (pending) await pending; await h.close() }
    })

})
