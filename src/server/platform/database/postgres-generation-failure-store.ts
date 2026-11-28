import type { PoolClient } from 'pg'
import { assertFailureRequest, assertGenerationRefundComplete, assertGenerationRefundHistory, generationRefundIdentityFromDebit,
  type GenerationFailureStore, type GenerationRefundHistoryStore, type GenerationRefundHistory, type GenerationRefundProof } from '../../generations/failure-store'
import type { RuntimeDatabase } from './contracts'
import { applyPostgresGenerationRefund } from './postgres-refunds'
import { withPostgresTransaction } from './postgres-transactions'

type Generation = GenerationRefundProof['generation'] & { providerRequestId: string | null }

/** 稳定业务键绑定同一份真实流水列，原扣费和退款证明共用。 */
function refundLedger(database: RuntimeDatabase, key: string) {
  return database.first<NonNullable<GenerationRefundHistory['ledger']>>(`SELECT user_id AS "userId",ref_id AS "refId",reason,delta,
    idempotency_key AS "idempotencyKey",created_at AS "createdAt" FROM credit_ledger WHERE idempotency_key=$1`, [key])
}

/** 完整历史全部来自调用者事务，LEFT JOIN保留缺批次的损坏分配。 */
async function refundHistory(database: RuntimeDatabase, id: string): Promise<GenerationRefundHistory> {
  const ledger = await refundLedger(database, `generation_refund:${id}`)
  const allocations = await database.query<{
    ledgerKey: string; grantId: string; amount: number; existingGrantId: string | null; grantUserId: string | null
  }>(`SELECT a.ledger_key AS "ledgerKey",a.grant_id AS "grantId",a.amount,g.id AS "existingGrantId",g.user_id AS "grantUserId"
    FROM credit_allocations a LEFT JOIN credit_grants g ON g.id=a.grant_id WHERE a.ledger_key=$1`, [`generation:${id}`])
  const fallbackGrants = await database.query<GenerationRefundProof['fallbackGrants'][number]>(`SELECT user_id AS "userId",source,ref_id AS "refId",amount,
    created_at AS "createdAt",expires_at AS "expiresAt" FROM credit_grants WHERE source='generation_refund' AND ref_id=$1`, [id])
  return {
    ledger, fallbackGrants,
    allocations: allocations.map((allocation) => ({
      ledgerKey: allocation.ledgerKey, grantId: allocation.grantId, amount: allocation.amount,
      grant: allocation.existingGrantId === null ? null : { id: allocation.existingGrantId, userId: allocation.grantUserId! },
    })),
  }
}

/** 普通失败证明仍组合真实当前任务，不伪造缺行任务的终态。 */
async function refundProof(database: RuntimeDatabase, generation: Generation): Promise<GenerationRefundProof> {
  return { generation, ...await refundHistory(database, generation.id) }
}

/** 账户先锁、任务后锁；失败标记和原路退款只能共同提交。 */
export function createPostgresGenerationFailureStore(pool: { connect(): Promise<PoolClient> }): GenerationFailureStore & GenerationRefundHistoryStore {
  return {
    assertMissingRefund(command) {
      return withPostgresTransaction(pool, async (database) => {
        // 同账户财务写先锁账户；缺账户不是本能力可推断的注销完成结果。
        const account = await database.first<{ id: string }>('SELECT id FROM users WHERE id=$1 FOR UPDATE', [command.userId])
        if (!account) throw new Error('Generation refund account is missing')
        const generation = await database.first<{ id: string }>('SELECT id FROM generations WHERE id=$1', [command.generationId])
        if (generation) throw new Error('Generation refund history requires a missing task')
        const debit = await refundLedger(database, `generation:${command.generationId}`)
        const identity = generationRefundIdentityFromDebit(command, debit)
        assertGenerationRefundHistory(identity, await refundHistory(database, command.generationId))
      })
    },
    async fail(command) {
      assertFailureRequest(command)
      return withPostgresTransaction(pool, async (database) => {
        const owner = await database.first<{ user_id: string }>('SELECT user_id FROM generations WHERE id=$1', [command.generationId])
        if (!owner) return false
        // 不用缺账户即抛错的通用 helper：锁等待期间物理级联删除属于任务缺失。
        const account = await database.first<{ id: string }>('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner.user_id])
        const generation = await database.first<Generation>(`SELECT id,user_id AS "userId",status,refunded,credits_cost AS "creditsCost",provider_request_id AS "providerRequestId"
          FROM generations WHERE id=$1 FOR UPDATE`, [command.generationId])
        if (!generation || (command.expectedRequestId !== undefined && generation.providerRequestId !== command.expectedRequestId)) return false
        if (!account || generation.userId !== owner.user_id) throw new Error('Generation refund ownership mismatch')
        if (generation.status === 'succeeded') return false
        const proof = await refundProof(database, generation)
        if (generation.status === 'failed' && generation.refunded === 1) {
          assertGenerationRefundComplete(proof)
          return false
        }
        if (!['queued', 'processing'].includes(generation.status) || generation.refunded !== 0) {
          throw new Error('Generation refund state mismatch')
        }
        // 旧退款键或额外回退批次不是准入依据，不能先改状态再把 helper 的 false 当成功。
        if (proof.ledger || proof.fallbackGrants.length) throw new Error('Generation already has refund records before failure')
        const code = command.code.slice(0, 100)
        await database.execute(`UPDATE generations SET status='failed',refunded=1,error_code=$2,error_message=$3,completed_at=$4,updated_at=$4
          WHERE id=$1`, [generation.id, code, command.message.slice(0, 1000), command.now])
        const changed = await applyPostgresGenerationRefund(database, {
          userId: generation.userId, generationId: generation.id, note: code, now: command.now,
        })
        if (!changed) throw new Error('Generation refund was not applied')
        // 首次退款同样验证完整结果；任何损坏会回滚此前所有写入。
        assertGenerationRefundComplete(await refundProof(database, { ...generation, status: 'failed', refunded: 1 }))
        return true
      })
    },
  }
}
