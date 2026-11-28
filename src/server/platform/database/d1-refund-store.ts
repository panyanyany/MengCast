import { clawbackStatements } from '../../credits'
import { planRefund } from '../../order-refund-policy'
import type { RefundStore, RefundCommand, RefundCommitResult } from '../../payments/refund-store'
import type { OrderRow } from '../../types'
import { createId } from '../../util'
import { referralClawbackStatements } from './d1-referral-ledger'
import { isCheckViolation, isLedgerIdempotencyConflict, isCreditAllocationConflict } from './errors'
import { createPaymentStore } from './payment-store'

/** D1 以原子 batch 的订单快照断言代替行锁；竞争只触发有界重读。 */
export function createD1RefundStore(db: D1Database): RefundStore {
  const events = createPaymentStore({ backend: 'd1', database: db })
  /** 退款支付号优先，避免续费事件命中初始订单。 */
  async function findOrder(provider: Parameters<RefundStore['findOrder']>[0], event: Parameters<RefundStore['findOrder']>[1]) {
    if (event.providerPaymentId) {
      const order = await db.prepare('SELECT * FROM orders WHERE provider=? AND provider_payment_id=?').bind(provider, event.providerPaymentId).first<OrderRow>()
      if (order) return order
    }
    return event.orderId ? db.prepare('SELECT * FROM orders WHERE id=? AND provider=?').bind(event.orderId, provider).first<OrderRow>() : null
  }
  /** 仅真实完成流水证明重复；不能将其它唯一约束当成退款重放。 */
  async function completed(order: OrderRow, key: string) {
    return !!await db.prepare("SELECT 1 FROM credit_ledger WHERE idempotency_key=? AND user_id=? AND ref_id=? AND reason='order_refund'").bind(key, order.user_id, order.id).first()
  }
  /** 事件替换失败记录与退款同批提交，成功事件永不覆盖。 */
  function eventStatements(command: RefundCommand) {
    const event = command.event
    return event ? [
      db.prepare("DELETE FROM payment_events WHERE provider=? AND event_id=? AND status='failed'").bind(event.provider, event.eventId),
      db.prepare('INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(createId('pev'), event.provider, event.eventId, event.eventType, event.orderId, event.status, event.error, event.payload.slice(0, 20000), event.now),
    ] : []
  }
  return { seen: events.seen, recordFailure: events.recordFailure, findOrder,
    async refund(command) {
      for (let attempt = 0; ; attempt++) {
        const order = await db.prepare('SELECT * FROM orders WHERE id=?').bind(command.orderId).first<OrderRow>()
        if (!order) throw new Error(`Refund order not found: ${command.orderId}`)
        if (command.event && (command.event.provider !== order.provider || command.event.orderId !== order.id)) throw new Error('Refund event does not match order')
        if (command.event) {
          const seen = await events.seen(command.event.provider, command.event.eventId)
          if (seen && seen !== 'failed') return { status: 'duplicate', orderId: order.id }
        }
        const key = `order_refund:${order.id}:${command.refund.refundKey}`
        const duplicate = await completed(order, key)
        const plan = planRefund(order, command.refund)
        const mismatch = !plan && !await events.hasPurchase(order) && order.status !== 'refunded' && !!await db.prepare("SELECT 1 FROM payment_events WHERE order_id=? AND status='mismatch'").bind(order.id).first()
        if (!plan && order.status !== 'refunded' && !mismatch) throw new Error(`refund before payment: order ${order.id} is ${order.status}`)
        const statements: D1PreparedStatement[] = [
          // 必须先验证真实账户和全部规划输入；失败时整个 batch 尚未写入账务。
          db.prepare(`INSERT INTO refund_guard(ok) SELECT CASE WHEN EXISTS (
            SELECT 1 FROM orders WHERE id=? AND user_id=? AND status=? AND refunded_amount_cents=?
            AND refunded_credits=? AND credits=? AND amount_cents=? AND paid_amount_cents IS ?
            AND subscription_id IS ?) THEN 1 ELSE 0 END`)
            .bind(order.id, order.user_id, order.status, order.refunded_amount_cents, order.refunded_credits,
              order.credits, order.amount_cents, order.paid_amount_cents, order.subscription_id),
          db.prepare('DELETE FROM refund_guard'),
        ]
        if (!duplicate && plan) {
          const reward = await db.prepare('SELECT invitee_id,inviter_id,status,reward_credits FROM referrals WHERE reward_order_id=?').bind(order.id)
            .first<{ invitee_id: string; inviter_id: string; status: string; reward_credits: number }>()
          if (reward && reward.invitee_id !== order.user_id) throw new Error('Refund reward account does not match order')
          // 预读奖励身份和状态必须在同批重验；竞争只能整体重计划，不能省略回收。
          statements.push(reward
            ? db.prepare(`INSERT INTO referral_guard(ok) SELECT COUNT(*)=1 FROM referrals WHERE reward_order_id=? AND invitee_id=? AND inviter_id=? AND status=? AND reward_credits=?`)
              .bind(order.id, order.user_id, reward.inviter_id, reward.status, reward.reward_credits)
            : db.prepare('INSERT INTO referral_guard(ok) SELECT COUNT(*)=0 FROM referrals WHERE reward_order_id=?').bind(order.id),
          db.prepare('DELETE FROM referral_guard'))
          statements.push(...clawbackStatements(db, { userId: order.user_id, maxAmount: plan.credits, reason: 'order_refund', refId: order.id,
            idempotencyKey: key, preferRefId: order.id, onlyPreferred: !!order.subscription_id,
            note: plan.full ? command.refund.note : `${command.refund.note} (partial ${plan.amountCents}/${plan.paidCents})` }))
          statements.push(db.prepare('UPDATE orders SET refunded_credits=refunded_credits+?,refunded_amount_cents=refunded_amount_cents+?,status=?,refunded_at=?,updated_at=? WHERE id=?')
            .bind(plan.credits, plan.amountCents, plan.full ? 'refunded' : 'paid', command.now, command.now, order.id))
          statements.push(...await referralClawbackStatements(db, order, command.now))
        } else if (mismatch) {
          statements.push(db.prepare("UPDATE orders SET status='refunded',refunded_amount_cents=?,refunded_at=?,updated_at=? WHERE id=?")
            .bind(command.refund.amountCents ?? command.refund.originalAmountCents ?? 0, command.now, command.now, order.id))
        }
        const result: RefundCommitResult = { status: duplicate || (!plan && !mismatch) ? 'duplicate' : 'processed', orderId: order.id,
          ...(mismatch ? { note: 'refund of unfulfilled mismatch payment' } : {}) }
        statements.push(...eventStatements(command))
        // 无事件的后台重复动作也记录审计；同批重计划沿用请求的固定动作ID。
        if (command.adminAudit) statements.push(db.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES (?,?,'order.refund','order',?,?,?)`).bind(command.adminAudit.auditId, command.adminAudit.adminUserId, order.id,
        JSON.stringify({ ...command.adminAudit.detail, status: result.status, refunded: result.status === 'processed' }), command.now))
        try {
          if (statements.length) await db.batch(statements)
          return result
        } catch (error) {
          if ((isCheckViolation(error, 'refund_snapshot_guard') || isCheckViolation(error, 'referral_claim_guard')) && attempt < 4) continue
          // 并发重放仅在确认完整业务退款流水或成功事件后返回重复。
          const message = error instanceof Error ? error.message : ''
          const eventConflict = /^(?:D1_ERROR: )?UNIQUE constraint failed: payment_events\.provider, payment_events\.event_id(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(message)
          if (eventConflict && command.event && attempt < 4) {
            let seen: string | null = null
            try { seen = await events.seen(command.event.provider, command.event.eventId) } catch { /* 保留原始提交异常。 */ }
            if (seen && seen !== 'failed') return { status: 'duplicate', orderId: order.id }
          }
          if (isLedgerIdempotencyConflict(error) || isCreditAllocationConflict(error)) {
            let done = false
            try { done = await completed(order, key) } catch { /* 保留原始提交异常。 */ }
            if (done && attempt < 4) continue
          }
          throw error
        }
      }
    },
  }
}
