import type { PoolClient } from 'pg'
import type { RuntimeDatabase } from './contracts'
import { createId } from '../../util'
import { recomputePostgresBalance } from './postgres-credits'
import { withPostgresAccountTransaction } from './postgres-transactions'

export interface GenerationRefund {
  userId: string
  generationId: string
  note: string
  now: string
}

interface RefundableGeneration {
  user_id: string
  status: string
  refunded: number
  credits_cost: number
}

/** 仅在账户锁取得后读取归属，防止调用者替其他用户退款。 */
async function ownedGeneration(database: RuntimeDatabase, entry: GenerationRefund) {
  const generation = await database.first<RefundableGeneration>('SELECT user_id,status,refunded,credits_cost FROM generations WHERE id=$1', [entry.generationId])
  if (!generation) throw new Error('Generation not found')
  if (generation.user_id !== entry.userId) throw new Error('Generation ownership mismatch')
  return generation
}

/** 失败状态与退款只能一起提交；成功任务不可转为退款失败。 */
export function refundPostgresGeneration(pool: { connect(): Promise<PoolClient> }, entry: GenerationRefund): Promise<boolean> {
  return withPostgresAccountTransaction(pool, [entry.userId], async (database) => {
    const generation = await ownedGeneration(database, entry)
    if (generation.status === 'succeeded') throw new Error('Succeeded generation cannot be refunded')
    await database.execute(`UPDATE generations SET status='failed',refunded=1,completed_at=COALESCE(completed_at,$2),updated_at=$2 WHERE id=$1`, [entry.generationId, entry.now])
    return applyPostgresGenerationRefund(database, entry)
  })
}

/** 组合入口必须已持有账户锁、同事务内设置 failed/refunded=1；不自行开嵌套事务。 */
export async function applyPostgresGenerationRefund(database: RuntimeDatabase, entry: GenerationRefund): Promise<boolean> {
  const generation = await ownedGeneration(database, entry)
  if (generation.status !== 'failed' || generation.refunded !== 1) throw new Error('Generation must be failed and marked refunded')
  const key = `generation_refund:${entry.generationId}`
  const existing = await database.first<{ user_id: string; ref_id: string; delta: number; reason: string }>(
    'SELECT user_id,ref_id,delta,reason FROM credit_ledger WHERE idempotency_key=$1', [key])
  if (existing) {
    if (existing.user_id !== entry.userId || existing.ref_id !== entry.generationId || existing.delta !== generation.credits_cost || existing.reason !== 'generation_refund') throw new Error('Generation refund ledger mismatch')
    return false
  }
  const allocations = await database.query<{ grant_id: string; amount: number; user_id: string }>(`SELECT a.grant_id,a.amount,g.user_id FROM credit_allocations a
    JOIN credit_grants g ON g.id=a.grant_id WHERE a.ledger_key=$1 ORDER BY a.grant_id`, [`generation:${entry.generationId}`])
  if (allocations.some((allocation) => allocation.user_id !== entry.userId)
    || (allocations.length > 0 && allocations.reduce((sum, allocation) => sum + allocation.amount, 0) !== generation.credits_cost)) throw new Error('Generation allocation mismatch')
  await database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,note,created_at)
    VALUES ($1,$2,$3,'generation_refund',$4,$5,$6,$7)`,
  [createId('led'), entry.userId, generation.credits_cost, entry.generationId, key, entry.note, entry.now])
  // 原批次有效期保留；已经到期的退款由下一次作废处理，不变成永久积分。
  for (const allocation of allocations) {
    await database.execute('UPDATE credit_grants SET remaining=remaining+$1 WHERE id=$2', [allocation.amount, allocation.grant_id])
  }
  if (!allocations.length && generation.credits_cost > 0) {
    await database.execute(`INSERT INTO credit_grants(id,user_id,source,ref_id,amount,remaining,expires_at,created_at)
      VALUES ($1,$2,'generation_refund',$3,$4,$4,NULL,$5)`, [createId('grt'), entry.userId, entry.generationId, generation.credits_cost, entry.now])
  }
  await recomputePostgresBalance(database, entry.userId)
  return true
}
