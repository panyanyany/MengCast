import type { Pool } from 'pg'
import { planRefund } from '../../order-refund-policy'
import type { RefundStore, RefundCommitResult } from '../../payments/refund-store'
import type { OrderRow } from '../../types'
import { createId } from '../../util'
import { createPaymentStore } from './payment-store'
import { createPostgresDatabase } from './postgres'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { applyPostgresClawback } from './postgres-expiry'

/** 退款先发现全部账户；取得统一账务锁后重读政策输入。 */
export function createPostgresRefundStore(pool: Pool): RefundStore {
  const database = createPostgresDatabase(pool)
  const events = createPaymentStore({ backend: 'postgres', pool })
  return { seen: events.seen, recordFailure: events.recordFailure,
    async findOrder(provider, event) {
      if (event.providerPaymentId) {
        const order = await database.first<OrderRow>('SELECT * FROM orders WHERE provider=$1 AND provider_payment_id=$2', [provider, event.providerPaymentId])
        if (order) return order
      }
      return event.orderId ? database.first<OrderRow>('SELECT * FROM orders WHERE id=$1 AND provider=$2', [event.orderId, provider]) : null
    },
    async refund(command) {
      const initial = await database.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [command.orderId])
      if (!initial) throw new Error(`Refund order not found: ${command.orderId}`)
      const referral = await database.first<{ inviter_id: string; invitee_id: string }>('SELECT inviter_id,invitee_id FROM referrals WHERE reward_order_id=$1', [initial.id])
      if (referral && referral.invitee_id !== initial.user_id) throw new Error('Refund reward account does not match order')
      return withPostgresAccountTransaction(pool, [initial.user_id, ...(referral ? [referral.inviter_id] : [])], async (db) => {
        const order = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [command.orderId])
        if (!order || order.user_id !== initial.user_id) throw new Error('Refund order account changed')
        const currentReferral = await db.first<{ inviter_id: string; invitee_id: string; status: string; reward_credits: number }>('SELECT inviter_id,invitee_id,status,reward_credits FROM referrals WHERE reward_order_id=$1', [order.id])
        if (currentReferral?.inviter_id !== referral?.inviter_id || (currentReferral && currentReferral.invitee_id !== order.user_id)) throw new Error('Refund reward account changed')
        if (command.event && (command.event.provider !== order.provider || command.event.orderId !== order.id)) throw new Error('Refund event does not match order')
        if (command.event) {
          const seen = await db.first<{ status: string }>('SELECT status FROM payment_events WHERE provider=$1 AND event_id=$2', [command.event.provider, command.event.eventId])
          if (seen && seen.status !== 'failed') return { status: 'duplicate', orderId: order.id }
        }
        const key = `order_refund:${order.id}:${command.refund.refundKey}`
        const duplicate = !!await db.first("SELECT 1 FROM credit_ledger WHERE idempotency_key=$1 AND user_id=$2 AND ref_id=$3 AND reason='order_refund'", [key, order.user_id, order.id])
        // 必须使用锁后快照；不同退款键不能各自按旧剩余额度回收。
        const plan = planRefund(order, command.refund)
        const purchase = await db.first("SELECT 1 FROM credit_ledger WHERE idempotency_key=$1 AND user_id=$2 AND reason='purchase' AND delta=$3 AND (ref_id=$4 OR ref_id IS NULL)", [`order:${order.id}`, order.user_id, order.credits, order.id])
        const mismatch = !plan && !purchase && order.status !== 'refunded' && !!await db.first("SELECT 1 FROM payment_events WHERE order_id=$1 AND status='mismatch'", [order.id])
        if (!plan && order.status !== 'refunded' && !mismatch) throw new Error(`refund before payment: order ${order.id} is ${order.status}`)
        if (!duplicate && plan) {
          await applyPostgresClawback(db, { userId: order.user_id, maxAmount: plan.credits, reason: 'order_refund', refId: order.id,
            idempotencyKey: key, preferRefId: order.id, onlyPreferred: !!order.subscription_id,
            note: plan.full ? command.refund.note : `${command.refund.note} (partial ${plan.amountCents}/${plan.paidCents})` }, command.now)
          await db.execute('UPDATE orders SET refunded_credits=refunded_credits+$1,refunded_amount_cents=refunded_amount_cents+$2,status=$3,refunded_at=$4,updated_at=$4 WHERE id=$5',
            [plan.credits, plan.amountCents, plan.full ? 'refunded' : 'paid', command.now, order.id])
          // 首笔部分退款也整笔回收；邀请人余额不足时领域回收自动封顶至零。
          if (currentReferral?.status === 'rewarded') {
            await applyPostgresClawback(db, { userId: currentReferral.inviter_id, maxAmount: currentReferral.reward_credits,
              reason: 'referral_refund', refId: order.id, idempotencyKey: `referral_refund:${order.id}`, preferRefId: order.id,
              note: 'referral refund' }, command.now)
            await db.execute("UPDATE referrals SET status='reversed',reversed_at=$1 WHERE reward_order_id=$2 AND invitee_id=$3 AND inviter_id=$4 AND status='rewarded'", [command.now, order.id, order.user_id, currentReferral.inviter_id])
          }
        } else if (mismatch) {
          await db.execute("UPDATE orders SET status='refunded',refunded_amount_cents=$1,refunded_at=$2,updated_at=$2 WHERE id=$3", [command.refund.amountCents ?? command.refund.originalAmountCents ?? 0, command.now, order.id])
        }
        if (command.event) {
          const e = command.event
          await db.execute("DELETE FROM payment_events WHERE provider=$1 AND event_id=$2 AND status='failed'", [e.provider, e.eventId])
          await db.execute('INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
            [createId('pev'), e.provider, e.eventId, e.eventType, e.orderId, e.status, e.error, e.payload.slice(0, 20000), e.now])
        }
        const result: RefundCommitResult = { status: duplicate || (!plan && !mismatch) ? 'duplicate' : 'processed', orderId: order.id,
          ...(mismatch ? { note: 'refund of unfulfilled mismatch payment' } : {}) }
        // 审计仍在全部账户锁内，即使重复退款也不能移到事务提交之后。
        if (command.adminAudit) await db.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES ($1,$2,'order.refund','order',$3,$4,$5)`, [command.adminAudit.auditId, command.adminAudit.adminUserId, order.id,
        JSON.stringify({ ...command.adminAudit.detail, status: result.status, refunded: result.status === 'processed' }), command.now])
        return result
      })
    },
  }
}
