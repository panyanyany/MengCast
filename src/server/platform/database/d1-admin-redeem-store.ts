import type { AdminRedeemStore } from '../../admin-redeem-store'
import { ApiError } from '../../util'

/** 仅兑换码主键冲突允许上层有限重生成；未知约束错误保留原对象。 */
function isCodeConflict(error: unknown) {
  return error instanceof Error && /^(?:D1_ERROR: )?UNIQUE constraint failed: redeem_codes\.code(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_PRIMARYKEY\))?)?$/.test(error.message)
}
/** 批次创建及首次停用与审计原子提交，不参与用户兑换或账务写入。 */
export function createD1AdminRedeemStore(database: D1Database): AdminRedeemStore {
  return {
    async createBatch(command) {
      const { adminUserId, auditId, now, batchId, codes, credits, maxUses, creditValidDays, expiresAt, note } = command
      try {
        await database.batch([
          database.prepare(`INSERT INTO redeem_codes(code,batch_id,credits,max_uses,credit_valid_days,expires_at,note,created_by,created_at)
            SELECT value,?,?,?,?,?,?,?,? FROM json_each(?)`)
            .bind(batchId, credits, maxUses, creditValidDays, expiresAt, note, adminUserId, now, JSON.stringify(codes)),
          database.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
            VALUES (?,?,'redeem.create','redeem_batch',?,?,?)`)
            .bind(auditId, adminUserId, batchId, JSON.stringify({ credits, count: codes.length, maxUses, creditValidDays, expiresAt, note }), now),
        ])
        return 'created'
      } catch (error) {
        if (isCodeConflict(error)) return { status: 'code_exists', cause: error }
        throw error
      }
    },
    async disable({ adminUserId, auditId, now, code }) {
      // 在同一批内先按未停用资格写审计，再更新；重复动作不会产生审计。
      const results = await database.batch([
        database.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          SELECT ?,?,'redeem.disable','redeem_code',code,NULL,? FROM redeem_codes WHERE code=? AND disabled_at IS NULL`)
          .bind(auditId, adminUserId, now, code),
        database.prepare('UPDATE redeem_codes SET disabled_at=? WHERE code=? AND disabled_at IS NULL').bind(now, code),
        database.prepare('SELECT code FROM redeem_codes WHERE code=?').bind(code),
      ])
      if (!results[2]!.results.length) throw new ApiError(404, 'not_found')
    },
  }
}
