import type { PoolClient } from 'pg'
import type { AdminRedeemStore } from '../../admin-redeem-store'
import { ApiError } from '../../util'
import { withPostgresTransaction } from './postgres-transactions'

/** 只识别兑换码原生主键；其它表或其它约束不得触发随机码重试。 */
function isCodeConflict(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === '23505'
    && 'table' in error && error.table === 'redeem_codes'
    && 'constraint' in error && error.constraint === 'redeem_codes_pkey'
}
/** 原生专用事务承载后台管理，不借用用户兑换消费能力。 */
export function createPostgresAdminRedeemStore(pool: { connect(): Promise<PoolClient> }): AdminRedeemStore {
  return {
    async createBatch(command) {
      const { adminUserId, auditId, now, batchId, codes, credits, maxUses, creditValidDays, expiresAt, note } = command
      try {
        await withPostgresTransaction(pool, async database => {
          await database.execute(`INSERT INTO redeem_codes(code,batch_id,credits,max_uses,credit_valid_days,expires_at,note,created_by,created_at)
            SELECT code,$1,$2,$3,$4,$5,$6,$7,$8 FROM json_array_elements_text($9::json) AS codes(code)`,
          [batchId, credits, maxUses, creditValidDays, expiresAt, note, adminUserId, now, JSON.stringify(codes)])
          await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
            VALUES ($1,$2,'redeem.create','redeem_batch',$3,$4,$5)`,
          [auditId, adminUserId, batchId, JSON.stringify({ credits, count: codes.length, maxUses, creditValidDays, expiresAt, note }), now])
        })
        return 'created'
      } catch (error) {
        if (isCodeConflict(error)) return { status: 'code_exists', cause: error }
        throw error
      }
    },
    disable({ adminUserId, auditId, now, code }) {
      return withPostgresTransaction(pool, async database => {
        // 行锁等待结束后数据库复核条件，只有真正首次停用才写审计。
        const changed = await database.first<{ code: string }>('UPDATE redeem_codes SET disabled_at=$1 WHERE code=$2 AND disabled_at IS NULL RETURNING code', [now, code])
        if (!changed) {
          const exists = await database.first('SELECT code FROM redeem_codes WHERE code=$1', [code])
          if (!exists) throw new ApiError(404, 'not_found')
          return
        }
        await database.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES ($1,$2,'redeem.disable','redeem_code',$3,NULL,$4)`, [auditId, adminUserId, code, now])
      })
    },
  }
}
