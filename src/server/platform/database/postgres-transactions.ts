import type { PoolClient } from 'pg'
import type { RuntimeDatabase } from './contracts'
import { createPostgresDatabase } from './postgres'
import { lockPostgresAccounts } from './account-locks'
import { creditTransactionAccounts, CreditIdempotencyConflictError } from './transactions'
import type { CreditTransactions } from './transactions'
import { applyPostgresLedger, expirePostgresCredits } from './postgres-credits'
import { applyPostgresClawback, alignPostgresSubscriptionGrant } from './postgres-expiry'
import { applyPostgresGenerationRefund } from './postgres-refunds'
import { postgresErrorLogValue } from '../../postgres-diagnostics'
import { nowIso } from '../../util'

/** 事务工作始终使用同一专用连接；账户锁和领域步骤由后续组合层执行。 */
export async function withPostgresTransaction<T>(pool: { connect(): Promise<PoolClient> }, work: (database: RuntimeDatabase) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  const database = createPostgresDatabase(client)
  let result: T
  try {
    await database.execute('BEGIN')
    result = await work(database)
    await database.execute('COMMIT')
  } catch (error) {
    let discard = false
    try {
      await database.execute('ROLLBACK')
    } catch (rollbackError) {
      console.error('PostgreSQL rollback failed', postgresErrorLogValue(rollbackError))
      // 回滚失败的连接不可回池复用；保留触发回滚的原始错误。
      discard = true
    }
    try {
      client.release(discard)
    } catch (releaseError) {
      console.error('PostgreSQL release failed', releaseError)
      // 清理失败不能覆盖导致事务失败的原始异常和堆栈。
    }
    throw error
  }
  // 成功路径的释放失败仍需报告；提交已经完成，不再尝试回滚。
  client.release()
  return result
}

/** 固定顺序锁定全部账户；回调只能在锁齐后读取或修改账务。 */
export function withPostgresAccountTransaction<T>(pool: { connect(): Promise<PoolClient> }, accountIds: readonly string[], work: (database: RuntimeDatabase) => Promise<T>): Promise<T> {
  return withPostgresTransaction(pool, async (database) => {
    await lockPostgresAccounts(database, accountIds)
    return work(database)
  })
}

/** 全部领域步骤共用一次账户锁和专用事务；业务 SQL 已由调用方选择方言。 */
export function createPostgresCreditTransactions(pool: { connect(): Promise<PoolClient> }): CreditTransactions {
  return {
    async execute(transaction) {
      const accounts = creditTransactionAccounts(transaction)
      return withPostgresAccountTransaction(pool, accounts, async (database) => {
        // 归属只在账户锁齐后复核，调用方提供的 userId 不能作为所有权证据。
        for (const step of transaction.steps) {
          if (step.kind !== 'generationRefund' && step.kind !== 'alignSubscriptionGrant') continue
          const table = step.kind === 'generationRefund' ? 'generations' : 'subscriptions'
          const id = step.kind === 'generationRefund' ? step.generationId : step.subscriptionId
          const owner = await database.first<{ user_id: string }>(`SELECT user_id FROM ${table} WHERE id=$1`, [id])
          if (owner?.user_id !== step.userId) throw new Error('Credit transaction account mismatch')
        }
        const writes: { changes: number }[] = []
        for (const step of transaction.steps) {
          switch (step.kind) {
            case 'ledger': await applyPostgresLedger(database, step.entry); break
            case 'clawback': await applyPostgresClawback(database, step.entry); break
            case 'expire': await expirePostgresCredits(database, step.userId, step.now); break
            case 'alignSubscriptionGrant': await alignPostgresSubscriptionGrant(database, step); break
            case 'generationRefund':
              if (!await applyPostgresGenerationRefund(database, { ...step, now: step.now ?? nowIso() })) {
                throw new CreditIdempotencyConflictError(`generation_refund:${step.generationId}`)
              }
              break
            case 'write': writes.push(await database.execute(step.sql, step.parameters)); break
          }
        }
        return { writes }
      })
    },
  }
}
