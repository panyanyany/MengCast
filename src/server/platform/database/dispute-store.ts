import { referralClawbackStatements } from './d1-referral-ledger'
import type { Pool } from 'pg'
import { clawbackStatements, ledgerStatements } from '../../credits'
import type { DisputeStore } from '../../payments/dispute-store'
import { planDispute, type DisputedOrder } from '../../payments/dispute-policy'
import type { PaymentEventRecord } from '../../payments/fulfillment-store'
import { createD1Database } from './d1'
import { createPostgresDatabase } from './postgres'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { applyPostgresClawback } from './postgres-expiry'
import { applyPostgresLedger } from './postgres-credits'
import { paymentEventWrite } from './payment-event-write'
import type { RuntimeDatabase } from './contracts'

/** 两库共享业务决议；D1批次核验快照，PG沿现有账户锁后重新规划。 */
export function createDisputeStore(source: { backend: 'd1'; database: D1Database } | { backend: 'postgres'; pool: Pool }): DisputeStore {
  const db = source.backend === 'd1' ? createD1Database(source.database) : createPostgresDatabase(source.pool)
  const p = (n: number) => source.backend === 'd1' ? '?' : `$${n}`
  /** 失败事件可重新处理；完成事件不覆盖，事件写入与账务同事务。 */
  const eventWrites = (record: PaymentEventRecord) => {
    const insert = paymentEventWrite(source.backend, record)
    return [ { sql: `DELETE FROM payment_events WHERE provider=${p(1)} AND event_id=${p(2)} AND status='failed'`, parameters: [record.provider,record.eventId] }, insert ]
  }
  return {
    async findOrder(provider, paymentId, orderId) {
      // 订阅事件优先使用本期支付号，不能误落首期metadata订单。
      if (paymentId) {
        const order = await db.first<DisputedOrder>(`SELECT * FROM orders WHERE provider=${p(1)} AND provider_payment_id=${p(2)}`, [provider,paymentId])
        if (order) return order
      }
      return orderId ? db.first<DisputedOrder>(`SELECT * FROM orders WHERE provider=${p(1)} AND id=${p(2)}`, [provider,orderId]) : null
    },
    async apply(expected, event, record) {
      /** 在已锁PG事务或D1批次提交前计算计划；D1所有输入另由批内guard复核。 */
      async function prepare(database: RuntimeDatabase, order: DisputedOrder) {
        const seen = await database.first<{ status: string }>(`SELECT status FROM payment_events WHERE provider=${p(1)} AND event_id=${p(2)}`, [record.provider,record.eventId])
        if (seen && seen.status !== 'failed') return { duplicate: true as const }
        if (order.status !== 'paid' && order.status !== 'refunded') throw new Error('Dispute arrived before fulfilled payment')
        const expiry = order.subscription_id ? await database.first<{ expires_at: string | null }>(`SELECT MAX(expires_at) AS expires_at FROM credit_grants WHERE user_id=${p(1)} AND ref_id=${p(2)} AND source='subscription'`, [order.user_id,order.id]) : null
        const account = await database.first<{ status: string }>(`SELECT status FROM users WHERE id=${p(1)}`, [order.user_id])
        if (!account) throw new Error('Dispute account missing')
        const plan = planDispute(order,event,record.now,expiry?.expires_at ?? null)
        // 反例：注销/封禁后胜诉不能重新产生可消费积分。终态仍如实登记。
        if (account.status !== 'active' && plan.restore > 0) { plan.restore = 0; plan.action = 'record' }
        const key = `dispute:${record.provider}:${event.disputeId}`
        const clawback = { userId: order.user_id, maxAmount: plan.maxClawback, reason: 'dispute' as const,
          refId: order.id, preferRefId: order.id, onlyPreferred: !!order.subscription_id, idempotencyKey: key }
        const ledger = { userId: order.user_id, delta: plan.restore, reason: 'dispute_won' as const,
          refId: order.id, idempotencyKey: `dispute_won:${record.provider}:${event.disputeId}`, expiresAt: plan.expiresAt }
        return { duplicate: false as const, order, plan, key, clawback, ledger, accountStatus: account.status, expiry: expiry?.expires_at ?? null }
      }
      const referral = event.stage === 'lost' ? await db.first<{ inviter_id: string; invitee_id: string }>(`SELECT inviter_id,invitee_id FROM referrals WHERE reward_order_id=${p(1)}`, [expected.id]) : null
      if (referral && referral.invitee_id !== expected.user_id) throw new Error('Dispute reward account mismatch')
      if (source.backend === 'postgres') return withPostgresAccountTransaction(source.pool,[expected.user_id,...(referral ? [referral.inviter_id] : [])],async database => {
        // 争议号来自外部，动态SQL仅使用绑定参数；禁止拼接支付商事件值。
        const update = (clawed: number, order: DisputedOrder, plan: ReturnType<typeof planDispute>) => ({
          sql: `UPDATE orders SET dispute_id=$1,dispute_status=$2,disputed_at=COALESCE(disputed_at,$3),
            dispute_credits=$4,refunded_credits=refunded_credits+$5,updated_at=$6
            ${plan.action === 'lose' ? ",status='refunded',refunded_at=COALESCE(refunded_at,$3),refunded_amount_cents=COALESCE(paid_amount_cents,amount_cents)" : ''}
            WHERE id=$7`,
          parameters: [event.disputeId,plan.status,record.now,clawed,(plan.maxClawback > 0 ? clawed : 0)-plan.restore,record.now,order.id],
        })
        const order = await database.first<DisputedOrder>('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[expected.id])
        if (!order || order.user_id !== expected.user_id || order.provider !== record.provider) throw new Error('Dispute order identity changed')
        const prepared = await prepare(database,order)
        if (prepared.duplicate) return { status: 'duplicate', credits: 0 }
        const { plan,clawback,ledger,key } = prepared
        if (plan.action === 'duplicate') {
          for (const write of eventWrites({ ...record, status: 'ignored' })) await database.execute(write.sql,write.parameters)
          return { status: 'duplicate', credits: 0 }
        }
        if (plan.maxClawback > 0) await applyPostgresClawback(database,clawback,record.now)
        if (plan.restore > 0) await applyPostgresLedger(database,ledger,record.now)
        const actual = plan.maxClawback > 0 ? Math.max(0,-(await database.first<{ delta: number }>('SELECT delta FROM credit_ledger WHERE idempotency_key=$1',[key]))!.delta) : (order.dispute_id === event.disputeId ? order.dispute_credits : 0)
        if (plan.action === 'lose') {
          const current = await database.first<{ inviter_id: string; invitee_id: string; status: string; reward_credits: number }>('SELECT * FROM referrals WHERE reward_order_id=$1',[order.id])
          if (current?.inviter_id !== referral?.inviter_id || current && current.invitee_id !== order.user_id) throw new Error('Dispute reward account changed')
          if (current?.status === 'rewarded') {
            await applyPostgresClawback(database,{ userId: current.inviter_id,maxAmount: current.reward_credits,
              reason: 'referral_refund',refId: order.id,preferRefId: order.id,idempotencyKey: `referral_refund:${order.id}` },record.now)
            await database.execute("UPDATE referrals SET status='reversed',reversed_at=$1 WHERE reward_order_id=$2 AND status='rewarded'",[record.now,order.id])
          }
        }
        if (plan.action !== 'ignore') { const write = update(actual,order,plan); await database.execute(write.sql,write.parameters) }
        const writes = eventWrites({ ...record, status: plan.action === 'ignore' ? 'ignored' : 'processed' })
        for (const write of writes) await database.execute(write.sql,write.parameters)
        return { status: plan.action === 'ignore' ? 'ignored' : 'processed', credits: plan.restore || (plan.maxClawback > 0 ? actual : 0) }
      })
      const prepared = await prepare(db,expected)
      if (prepared.duplicate) return { status: 'duplicate', credits: 0 }
      const { plan,clawback,ledger,key,accountStatus,expiry } = prepared, d1 = source.database
      const writes = [d1.prepare(`INSERT INTO dispute_guard(ok) SELECT CASE WHEN EXISTS
        (SELECT 1 FROM orders WHERE id=? AND user_id=? AND provider=? AND status=? AND refunded_credits=?
          AND refunded_amount_cents=? AND dispute_id IS ? AND dispute_status IS ? AND dispute_credits=?
          AND credits=? AND amount_cents=? AND paid_amount_cents IS ? AND subscription_id IS ?
          AND (SELECT status FROM users WHERE id=orders.user_id)=?
          AND (SELECT MAX(expires_at) FROM credit_grants WHERE user_id=orders.user_id AND ref_id=orders.id AND source='subscription') IS ?)
        THEN 1 ELSE 0 END`).bind(expected.id,expected.user_id,record.provider,expected.status,expected.refunded_credits,
          expected.refunded_amount_cents,expected.dispute_id,expected.dispute_status,expected.dispute_credits,
          expected.credits,expected.amount_cents,expected.paid_amount_cents,expected.subscription_id,accountStatus,expiry), d1.prepare('DELETE FROM dispute_guard')]
      if (plan.action === 'duplicate') {
        for (const write of eventWrites({ ...record,status: 'ignored' })) writes.push(d1.prepare(write.sql).bind(...write.parameters))
        await d1.batch(writes)
        return { status: 'duplicate', credits: 0 }
      }
      if (plan.maxClawback > 0) writes.push(...clawbackStatements(d1,clawback,record.now))
      if (plan.restore > 0) writes.push(...ledgerStatements(d1,ledger,record.now))
      if (plan.action !== 'ignore') {
        // 实际回收由同批次流水读取；所有外部值绑定，不能使用字符串拼接。
        const actual = plan.maxClawback > 0 ? 'COALESCE((SELECT -delta FROM credit_ledger WHERE idempotency_key=?),0)' : '?'
        writes.push(d1.prepare(`UPDATE orders SET dispute_id=?,dispute_status=?,disputed_at=COALESCE(disputed_at,?),
          dispute_credits=${actual},refunded_credits=refunded_credits+${actual}-?,updated_at=?
          ${plan.action === 'lose' ? ",status='refunded',refunded_at=COALESCE(refunded_at,?),refunded_amount_cents=COALESCE(paid_amount_cents,amount_cents)" : ''} WHERE id=?`)
          .bind(event.disputeId,plan.status,record.now,plan.maxClawback > 0 ? key : (expected.dispute_id === event.disputeId ? expected.dispute_credits : 0),
            plan.maxClawback > 0 ? key : 0,plan.restore,record.now,...(plan.action === 'lose' ? [record.now] : []),expected.id))
      }
      if (plan.action === 'lose') {
        const reward = await db.first<{ inviter_id: string; invitee_id: string; status: string; reward_credits: number }>('SELECT * FROM referrals WHERE reward_order_id=?',[expected.id])
        if (reward && reward.invitee_id !== expected.user_id) throw new Error('Dispute reward account mismatch')
        // 先复核奖励快照，避免并发创建奖励导致漏回收。
        writes.push(reward ? d1.prepare(`INSERT INTO referral_guard(ok) SELECT COUNT(*)=1 FROM referrals
          WHERE reward_order_id=? AND inviter_id=? AND invitee_id=? AND status=? AND reward_credits=?`)
          .bind(expected.id,reward.inviter_id,reward.invitee_id,reward.status,reward.reward_credits)
          : d1.prepare('INSERT INTO referral_guard(ok) SELECT COUNT(*)=0 FROM referrals WHERE reward_order_id=?').bind(expected.id),
          d1.prepare('DELETE FROM referral_guard'),...await referralClawbackStatements(d1, expected, record.now))
      }
      for (const write of eventWrites({ ...record, status: plan.action === 'ignore' ? 'ignored' : 'processed' })) writes.push(d1.prepare(write.sql).bind(...write.parameters))
      await d1.batch(writes)
      const actual = plan.maxClawback > 0 ? Math.max(0,-(await db.first<{ delta: number }>('SELECT delta FROM credit_ledger WHERE idempotency_key=?',[key]))!.delta) : 0
      return { status: plan.action === 'ignore' ? 'ignored' : 'processed', credits: plan.restore || actual }
    },
  }
}
