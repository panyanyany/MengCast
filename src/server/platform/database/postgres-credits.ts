import type { PoolClient } from 'pg'
import type { LedgerEntry } from '../../credits'
import { createId, nowIso } from '../../util'
import type { RuntimeDatabase } from './contracts'
import { withPostgresAccountTransaction } from './postgres-transactions'

/** 余额不足是明确业务失败；未知数据库约束仍原样向外抛出。 */
export class InsufficientCreditsError extends Error {
  constructor() { super('Insufficient credits'); this.name = 'InsufficientCreditsError' }
}

/** 唯一业务入口：同账户串行化，所有账务写入和幂等冲突统一提交或回滚。 */
export function postPostgresLedger(pool: { connect(): Promise<PoolClient> }, entry: LedgerEntry): Promise<void> {
  return withPostgresAccountTransaction(pool, [entry.userId], (database) => applyPostgresLedger(database, entry))
}

/** 仅供已持有全部账户锁的领域事务组合；不得直接交给普通连接调用。 */
export async function applyPostgresLedger(database: RuntimeDatabase, entry: LedgerEntry, now = nowIso()): Promise<void> {
  // 先写稳定幂等键；重复扣费也必须报告流水冲突，而不是被余额不足覆盖。
  await database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,note,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [createId('led'), entry.userId, entry.delta, entry.reason, entry.refId ?? null, entry.idempotencyKey, entry.note ?? null, now])
  if (entry.delta > 0) {
    await database.execute(`INSERT INTO credit_grants(id,user_id,source,ref_id,amount,remaining,expires_at,created_at)
      VALUES ($1,$2,$3,$4,$5,$5,$6,$7)`,
    [createId('grt'), entry.userId, entry.reason, entry.refId ?? null, entry.delta, entry.expiresAt ?? null, now])
  } else {
    await expirePostgresCredits(database, entry.userId, now)
    const grants = await database.query<{ id: string; remaining: number }>(`SELECT id,remaining FROM credit_grants
      WHERE user_id=$1 AND remaining>0 AND (expires_at IS NULL OR expires_at>$2)
      ORDER BY expires_at NULLS LAST,created_at,id`, [entry.userId, now])
    let needed = -entry.delta
    if (grants.reduce((sum, grant) => sum + grant.remaining, 0) < needed) throw new InsufficientCreditsError()
    for (const grant of grants) {
      if (needed <= 0) break
      const amount = Math.min(grant.remaining, needed)
      await database.execute('INSERT INTO credit_allocations(ledger_key,grant_id,amount) VALUES ($1,$2,$3)', [entry.idempotencyKey, grant.id, amount])
      await database.execute('UPDATE credit_grants SET remaining=remaining-$1 WHERE id=$2', [amount, grant.id])
      needed -= amount
    }
  }
  await recomputePostgresBalance(database, entry.userId)
}

/** 单账户到期基础；调用方必须先取得账户锁，并与扣费共用事务。 */
export async function expirePostgresCredits(database: RuntimeDatabase, userId: string, now: string): Promise<void> {
  const expiring = await database.query<{ id: string; remaining: number; source: string }>(
    'SELECT id,remaining,source FROM credit_grants WHERE user_id=$1 AND remaining>0 AND expires_at<=$2 ORDER BY id', [userId, now])
  for (const grant of expiring) {
    await database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,note,created_at)
      VALUES ($1,$2,$3,'expire',$4,$5,$6,$7)`,
    [createId('led'), userId, -grant.remaining, grant.id, `expire:${grant.id}:${now}`, grant.source, now])
    await database.execute('UPDATE credit_grants SET remaining=0 WHERE id=$1', [grant.id])
  }
  await recomputePostgresBalance(database, userId)
}

/** 缓存始终取批次总和，供退款和到期等已锁定的领域步骤复用。 */
export async function recomputePostgresBalance(database: RuntimeDatabase, userId: string): Promise<void> {
  await database.execute(`UPDATE users SET credits=(SELECT COALESCE(SUM(remaining),0) FROM credit_grants WHERE user_id=$1) WHERE id=$1`, [userId])
}
