import type { PoolClient } from 'pg'
import type { RuntimeDatabase } from './contracts'
import type { ClawbackEntry, CreditTransactionStep } from './transactions'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { createId, nowIso } from '../../util'
import { expirePostgresCredits, recomputePostgresBalance } from './postgres-credits'

type PoolConnection = { connect(): Promise<PoolClient> }
type Alignment = Extract<CreditTransactionStep, { kind: 'alignSubscriptionGrant' }>

/** 到期扫描按账户取得同一把账务锁，不在无锁状态读取批次。 */
export function expirePostgresAccount(pool: PoolConnection, userId: string, now: string) {
  return withPostgresAccountTransaction(pool, [userId], database => expirePostgresCredits(database, userId, now))
}

/** 回收与扣费共用账户锁。 */
export function clawbackPostgresCredits(pool: PoolConnection, entry: ClawbackEntry, now = nowIso()) {
  return withPostgresAccountTransaction(pool, [entry.userId], database => applyPostgresClawback(database, entry, now))
}

/** 已锁事务内的回收步骤。 */
export async function applyPostgresClawback(database: RuntimeDatabase, entry: ClawbackEntry, now = nowIso()): Promise<void> {
  await expirePostgresCredits(database, entry.userId, now)
  // 先占业务幂等键，后续任何失败都回滚；不能吞掉其他约束冲突。
  await database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,note,created_at)
    VALUES ($1,$2,0,$3,$4,$5,$6,$7)`,
  [createId('led'), entry.userId, entry.reason, entry.refId ?? null, entry.idempotencyKey, entry.note ?? null, now])
  const preferred = entry.preferRefId ?? null
  const grants = await database.query<{ id: string; remaining: number }>(`SELECT id,remaining FROM credit_grants
    WHERE user_id=$1 AND remaining>0 AND (expires_at IS NULL OR expires_at>$2)
      AND (NOT $4::boolean OR ref_id=$3)
    ORDER BY CASE WHEN ref_id=$3 THEN 0 ELSE 1 END,expires_at NULLS LAST,created_at,id`,
  [entry.userId, now, preferred, entry.onlyPreferred === true && !!preferred])
  let needed = Math.max(0, entry.maxAmount)
  let actual = 0
  for (const grant of grants) {
    if (needed <= 0) break
    const amount = Math.min(grant.remaining, needed)
    await database.execute('INSERT INTO credit_allocations(ledger_key,grant_id,amount) VALUES ($1,$2,$3)', [entry.idempotencyKey, grant.id, amount])
    await database.execute('UPDATE credit_grants SET remaining=remaining-$1 WHERE id=$2', [amount, grant.id])
    actual += amount
    needed -= amount
  }
  await database.execute('UPDATE credit_ledger SET delta=$1 WHERE idempotency_key=$2', [-actual, entry.idempotencyKey])
  await recomputePostgresBalance(database, entry.userId)
}

/** 已锁事务内仅对齐当前订阅周期。 */
export async function alignPostgresSubscriptionGrant(database: RuntimeDatabase, entry: Alignment): Promise<void> {
  await database.execute(`UPDATE credit_grants SET expires_at=$1
    WHERE user_id=$2 AND id=(SELECT id FROM credit_grants
      WHERE user_id=$2 AND source='subscription' AND ref_id=$3 AND remaining>0 AND expires_at>$4
      ORDER BY expires_at DESC,id LIMIT 1)
    AND EXISTS (SELECT 1 FROM subscriptions WHERE id=$5 AND user_id=$2
      AND current_order_id=$3 AND current_period_start=$6 AND current_period_end=$7)`,
  [entry.expiresAt, entry.userId, entry.orderId, entry.now ?? nowIso(), entry.subscriptionId, entry.periodStart, entry.periodEnd])
}
