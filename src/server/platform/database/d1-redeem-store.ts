import { ledgerStatements } from '../../credits'
import { planRedeem, redeemRejection } from '../../redeem-policy'
import type { RedeemCodeRow, RedeemStore } from '../../redeem-store'
import { isCheckViolation } from './errors'

const fields = ['credits', 'batch_id', 'credit_valid_days', 'max_uses', 'used_count', 'disabled_at', 'expires_at'] as const

/** 仅同码同用户使用主键允许重读，未知唯一约束保持原始异常。 */
function useConflict(error: unknown) {
  return error instanceof Error && /^(?:D1_ERROR: )?UNIQUE constraint failed: redeem_uses\.code, redeem_uses\.user_id(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_PRIMARYKEY\))?)?$/.test(error.message)
}

/** 预读用于政策规划，完整奖励配置及资格在同批首句重新证明。 */
export function createD1RedeemStore(db: D1Database): RedeemStore {
  return { async redeem(command) {
    for (let attempt = 0; ; attempt++) {
      const [codes, uses] = await db.batch([
        db.prepare('SELECT * FROM redeem_codes WHERE code=?').bind(command.code),
        db.prepare('SELECT 1 FROM redeem_uses WHERE code=? AND user_id=?').bind(command.code, command.userId),
      ])
      const row = (codes!.results[0] as RedeemCodeRow | undefined) ?? null
      const plan = planRedeem(command, { row, redeemed: uses!.results.length > 0 })
      // 政策已拒绝不存在的码；此分支仅帮助类型系统保留明确的真实快照。
      if (!row) throw new Error('Redeem code disappeared before planning')
      const proof = db.prepare(`INSERT INTO redeem_guard(ok) SELECT EXISTS
        (SELECT 1 FROM redeem_codes WHERE code=?1 AND ${fields.map((field, i) => `${field} IS ?${i + 3}`).join(' AND ')}
          AND disabled_at IS NULL AND (expires_at IS NULL OR expires_at>?10) AND used_count<max_uses)
        AND NOT EXISTS (SELECT 1 FROM redeem_uses WHERE code=?1 AND user_id=?2)`)
        .bind(command.code, command.userId, ...fields.map(field => row[field]), command.now)
      try {
        await db.batch([
          proof, db.prepare('DELETE FROM redeem_guard'),
          db.prepare('INSERT INTO redeem_uses(code,user_id,created_at) VALUES (?,?,?)').bind(command.code, command.userId, command.now),
          db.prepare('UPDATE redeem_codes SET used_count=used_count+1 WHERE code=?').bind(command.code),
          ...ledgerStatements(db, plan.ledger),
        ])
      } catch (error) {
        if (isCheckViolation(error, 'redeem_snapshot_guard') || useConflict(error)) {
          if (attempt < 2) continue
          // 最后一轮竞争可能刚耗尽名额；仅只读诊断，不追加写入或无限重试。
          let rejection
          try {
            const [latestCodes, latestUses] = await db.batch([
              db.prepare('SELECT * FROM redeem_codes WHERE code=?').bind(command.code),
              db.prepare('SELECT 1 FROM redeem_uses WHERE code=? AND user_id=?').bind(command.code, command.userId),
            ])
            rejection = redeemRejection((latestCodes!.results[0] as RedeemCodeRow | undefined) ?? null,
              latestUses!.results.length > 0, command.now)
          } catch { throw error }
          if (rejection) throw rejection
        }
        throw error
      }
      return plan.result
    }
  } }
}
