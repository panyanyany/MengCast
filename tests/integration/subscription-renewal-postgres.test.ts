import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { planSubscriptionRenewal } from '../../src/server/order-subscription-renewal-policy'
import { SubscriptionRenewalConflictError, type PaymentCommit } from '../../src/server/payments/fulfillment-store'
import type { PaidEvent } from '../../src/server/payments/types'

const seed = { userId: 'buyer', orderId: 'original', generationId: 'generation' }
const now = '2026-10-27T00:00:00.000Z'
const event: PaidEvent = { kind: 'paid', eventId: 'renewal', eventType: 'paid', orderId: 'original', providerOrderId: 'remote', providerPaymentId: 'payment', paidAmount: '1.00', paidAmountCents: 100, paidCurrency: 'USD' }
/** 真实订阅种子与共用政策规划；测试不复制金额和周期算法。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.seed(seed)
  await h.database.execute("UPDATE orders SET source='search',campaign='launch' WHERE id='original'")
  await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,amount_cents,currency,status,current_order_id,current_period_start,current_period_end,grants_done,created_at,updated_at)
    VALUES ('sub','buyer','mock','remote','starter','month',10,100,'USD','active','original','2026-09-27','2026-10-27',1,$1,$1)`, [now])
  const store = createPaymentStore({ backend: 'postgres', pool: h.pool! })
  const expected = (await store.findSubscription('mock', 'remote'))!
  const plan = await planSubscriptionRenewal('mock', event, { providerSubscriptionId: 'remote' }, expected, now, null)
  const command: Extract<PaymentCommit, { kind: 'renewal' }> = { kind: 'renewal', accountIds: ['buyer'], renewal: plan.command,
    event: { provider: 'mock', eventId: 'renewal', eventType: 'paid', orderId: plan.command.order.id, status: 'processed', error: null, payload: '{}', now } }
  return { ...h, store, command }
}
describe('PostgreSQL 原子续费', () => {
  it('订单、归因、有效期、订阅、账务与事件同时提交', async () => {
    const h = await setup()
    try {
      const result = await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ source: 'search', campaign: 'launch', subscription_id: 'sub', credits: 10 })
      expect(result).toEqual({ orderChanges: 1, eventChanges: 1 })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      expect(await h.store.findSubscription('mock', 'remote')).toMatchObject(h.command.renewal!.subscription)
      expect(await h.database.first('SELECT expires_at FROM credit_grants')).toEqual({ expires_at: h.command.renewal!.ledger.expiresAt })
    } finally { await h.close() }
  })
  it('待处理金额异常不发积分、不推进；正确通知恢复同一派生订单', async () => {
    const h = await setup()
    try {
      h.command.renewal!.order.status = 'pending'
      h.command.renewal!.order.event = { ...event, paidAmount: '0.01', paidAmountCents: 1 }
      h.command.event.status = 'mismatch'
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.renewal!.expected)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      h.command.renewal!.order.status = 'paid'; h.command.renewal!.order.event = event
      h.command.event.eventId = 'corrected'; h.command.event.status = 'processed'
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ id: h.command.renewal!.order.id, paid_amount_cents: 100 })
      expect(await h.database.query('SELECT id FROM orders')).toHaveLength(2)
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      h.command.event.eventId = 'replay'
      await expect(h.store.commit(h.command)).rejects.toBeInstanceOf(SubscriptionRenewalConflictError)
      expect(await h.store.seen('mock', 'replay')).toBeNull()
    } finally { await h.close() }
  })
  it.each(["amount_cents=101", "current_period_end='2027-01-01'", "status='canceled'", "provider_subscription_id='changed'", "credits_per_month=11"])(
    '真实锁等待后拒绝过期快照 %s', async (patch) => {
      const h = await setup(), blocker = await h.pool!.connect()
      let pending: Promise<unknown> | undefined
      try {
        await blocker.query('BEGIN')
        await blocker.query("SELECT id FROM users WHERE id='buyer' FOR UPDATE")
        const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
        // 在独立连接确认真实等待账户锁后才改变规划输入，避免依靠计时猜测并发。
        pending = h.store.commit(h.command).then(() => null, (error: unknown) => error)
        let waiting = false
        for (let i = 0; i < 100 && !waiting; i++) {
          const rows = await h.pool!.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])
          waiting = rows.rowCount! > 0
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(waiting).toBe(true)
        await blocker.query(`UPDATE subscriptions SET ${patch} WHERE id='sub'`)
        await blocker.query('COMMIT')
        expect(await pending).toBeInstanceOf(SubscriptionRenewalConflictError)
        expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
        expect(await h.store.seen('mock', 'renewal')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await pending; await h.close() }
    })
  it('订阅尾写未知 CHECK 原错误上抛，先前订单、积分和事件全回滚', async () => {
    const h = await setup()
    try {
      await h.database.execute("ALTER TABLE subscriptions ADD CONSTRAINT renewal_tail_failure CHECK (grants_done<>1 OR current_order_id='original')")
      await expect(h.store.commit(h.command)).rejects.toMatchObject({ code: '23514', constraint: 'renewal_tail_failure' })
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.store.seen('mock', 'renewal')).toBeNull()
      expect(await h.store.findSubscription('mock', 'remote')).toEqual(h.command.renewal!.expected)
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await h.close() }
  })
  it.each(['account', 'ledger', 'order', 'provider', 'remote', 'attribution', 'subscriptionOwner'])(
    '拒绝伪造付款身份 %s', async (field) => {
      const h = await setup()
      try {
        const r = h.command.renewal!
        if (field === 'account') h.command.accountIds = []
        if (field === 'ledger') r.ledger.refId = 'wrong'
        if (field === 'order') r.order.id = 'wrong'
        if (field === 'provider') h.command.event.provider = 'stripe'
        if (field === 'remote') r.order.event = { ...event, subscription: { providerSubscriptionId: 'wrong' } }
        if (field === 'subscriptionOwner') r.expected.user_id = 'wrong'
        if (field === 'attribution') {
          await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
          await h.database.execute("UPDATE orders SET user_id='other' WHERE id='original'")
        }
        await expect(h.store.commit(h.command)).rejects.toThrow()
        expect(await h.store.seen('mock', 'renewal')).toBeNull()
        expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
      } finally { await h.close() }
    })

  it('历史订阅无来源订单仍可续费，归因为空', async () => {
    const h = await setup()
    try {
      await h.database.execute("UPDATE subscriptions SET current_order_id=NULL WHERE id='sub'")
      h.command.renewal!.expected.current_order_id = null
      await h.store.commit(h.command)
      expect(await h.store.findPaidOrder('mock', 'payment')).toMatchObject({ source: null, campaign: null })
      expect(await h.read(seed)).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    } finally { await h.close() }
  })
  it('已有事件的原生唯一冲突不能提交续费订单或积分', async () => {
    const h = await setup()
    try {
      await h.store.commit({ kind: 'event', accountIds: [], event: h.command.event })
      await expect(h.store.commit(h.command)).rejects.toMatchObject({ code: '23505' })
      expect(await h.store.findPaidOrder('mock', 'payment')).toBeNull()
      expect(await h.read(seed)).toMatchObject({ balance: 0, ledger: 0, grants: 0 })
    } finally { await h.close() }
  })

})
