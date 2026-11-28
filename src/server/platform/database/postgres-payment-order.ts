import type { Pool } from 'pg'
import { PaymentOrderConflictError, SubscriptionActivationConflictError, type PaymentOrderCommit } from '../../payments/fulfillment-store'
import type { OrderRow } from '../../types'
import { paymentOrderSteps } from './payment-order-steps'
import { createPostgresDatabase } from './postgres'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { applyPostgresLedger } from './postgres-credits'
import { referralRejection, referralWindow } from '../../referrals'

/** PostgreSQL 在排序后的账户锁内复核付款快照，再写账务与邀请奖励。 */
export async function commitPostgresPayment(pool: Pool, command: PaymentOrderCommit) {
  const database = createPostgresDatabase(pool)
  const steps = paymentOrderSteps('postgres', command)
  const buyer = command.ledger?.userId
  const rewardEnabled = command.referralCredits !== undefined && command.order.mode === 'paid' && buyer
  const referral = rewardEnabled ? await database.first<{ inviter_id: string }>('SELECT inviter_id FROM referrals WHERE invitee_id=$1', [buyer]) : null
  const accounts = [...command.accountIds, ...(referral ? [referral.inviter_id] : [])]
  const writes = await withPostgresAccountTransaction(pool, accounts, async (db) => {
    if (command.order.expected) {
      const expected = command.order.expected
      const current = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [command.order.id])
      // 先在同账户锁内证明规划身份与终态，失败时连同事件和积分一起回滚。
      if (expected.id !== command.order.id || expected.provider !== command.event.provider
        || !command.accountIds.includes(expected.user_id) || (command.ledger && command.ledger.userId !== expected.user_id)
        || !current || current.status === 'paid' || current.status === 'refunded'
        || Object.keys(expected).some((key) => current[key as keyof OrderRow] !== expected[key as keyof typeof expected]))
        throw new PaymentOrderConflictError(command.order.id)
    }
    if (command.kind === 'activation') {
      const expected = command.activation.order
      const current = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [expected.id])
      // 账户锁取得后复核归属和不可变规划输入；退款与已完成订单绝不重新激活。
      if (!current || current.provider !== command.event.provider || current.status === 'paid' || current.status === 'refunded'
        || Object.keys(expected).some((key) => current[key as keyof OrderRow] !== expected[key as keyof typeof expected]))
        throw new SubscriptionActivationConflictError(expected.id)
    }
    const result: { changes: number }[] = []
    for (const step of steps) {
      if (step.kind === 'ledger') await applyPostgresLedger(db, step.entry)
      else if (step.kind === 'write') result.push(await db.execute(step.sql, step.parameters))
    }
    if (referral) {
      // 全部账户锁齐后读取政策输入；同一邀请人的不同买家也共享额度串行化。
      const row = await db.first<{ inviter_id: string; status: string; recent: string }>(`SELECT r.inviter_id,u.status,
        (SELECT COUNT(*) FROM referrals x WHERE x.inviter_id=r.inviter_id AND x.rewarded_at>$1) AS recent
        FROM referrals r JOIN users u ON u.id=r.inviter_id WHERE r.invitee_id=$2 AND r.status='pending'`, [referralWindow(command.event.now), buyer!])
      if (row) {
        if (row.inviter_id !== referral.inviter_id) throw new Error('Referral inviter changed')
        const rejection = referralRejection(command.referralCredits!, row.status, Number(row.recent))
        if (rejection) await db.execute("UPDATE referrals SET status='rejected',reject_reason=$1 WHERE invitee_id=$2", [rejection, buyer!])
        else {
          await db.execute("UPDATE referrals SET status='rewarded',reward_order_id=$1,reward_credits=$2,rewarded_at=$3 WHERE invitee_id=$4", [command.order.id, command.referralCredits!, command.event.now, buyer!])
          await applyPostgresLedger(db, { userId: row.inviter_id, delta: command.referralCredits!, reason: 'referral', refId: command.order.id, idempotencyKey: `referral:${command.order.id}` })
        }
      }
    }
    return result
  })

  return { eventChanges: writes[1].changes, orderChanges: writes.at(-1)!.changes }
}
