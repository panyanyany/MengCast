import { PaymentOrderConflictError, SubscriptionActivationConflictError, type PaymentOrderCommit } from '../../payments/fulfillment-store'
import { paymentOrderSteps } from './payment-order-steps'
import { createD1CreditTransactions } from './d1-transactions'
import { referralRewardStatements } from './d1-referral-ledger'
import { isCheckViolation } from './errors'
import { ledgerStatements } from '../../credits'
import type { CreditTransactionStep } from './transactions'

/** D1 以同批断言保护付款快照与奖励领取，只重试可识别的资格变化。 */
export async function commitD1Payment(database: D1Database, command: PaymentOrderCommit) {
  const transactions = createD1CreditTransactions(database)
  const steps = paymentOrderSteps('d1', command)
  let writes: { changes: number }[]

  const expected = command.order.expected ?? command.activation?.order
  const conflict = () => command.kind === 'activation' ? new SubscriptionActivationConflictError(command.order.id) : new PaymentOrderConflictError(command.order.id)
  const guards: CreditTransactionStep[] = []
  if (expected) {
    if (expected.id !== command.order.id || !command.accountIds.includes(expected.user_id)
      || ('provider' in expected && expected.provider !== command.event.provider)
      || (command.ledger && command.ledger.userId !== expected.user_id)) throw conflict()
    const columns = ['id','user_id','package_id','credits','amount_cents','currency'] as const
    // 首部断言必须与事件、积分及奖励同批，预读或零行 UPDATE 不能阻止陈旧付款入账。
    guards.push({ kind: 'write', sql: `INSERT INTO payment_guard(ok) SELECT CASE WHEN EXISTS
      (SELECT 1 FROM orders WHERE ${columns.map((key) => `${key} IS ?`).join(' AND ')}
        AND provider=? AND status NOT IN ('paid','refunded')) THEN 1 ELSE 0 END`,
      parameters: [...columns.map((key) => expected[key]), command.event.provider] },
    { kind: 'write', sql: 'DELETE FROM payment_guard' })
  }
  for (let attempt = 0; ; attempt++) {
    const reward = command.referralCredits !== undefined && command.order.mode === 'paid' && command.ledger
      ? await referralRewardStatements(database, { id: command.order.id, user_id: command.ledger.userId }, command.referralCredits, command.event.now) : []
    // 原子 batch 失败才重读资格；只有专用领取断言允许重计划，未知错误原样上抛。
    try {
      if (!reward.length) {
        const result = await transactions.execute({ accountIds: command.accountIds, steps: [...guards, ...steps] })
        writes = result.writes.slice(guards.length)
        break
      }
      const base = [...guards, ...steps].flatMap((step) => step.kind === 'ledger' ? ledgerStatements(database, step.entry)
        : step.kind === 'write' ? [database.prepare(step.sql).bind(...(step.parameters ?? []))] : [])
      const result = await database.batch([...base, ...reward])
      writes = [{ changes: result[guards.length].meta.changes }, { changes: result[guards.length + 1].meta.changes }, { changes: result[base.length - 1].meta.changes }]
      break
    } catch (error) {
      if (guards.length && isCheckViolation(error, 'payment_snapshot_guard')) throw conflict()
      if (!isCheckViolation(error, 'referral_claim_guard') || attempt >= 2) throw error
    }
  }

  return { eventChanges: writes[1].changes, orderChanges: writes.at(-1)!.changes }
}
