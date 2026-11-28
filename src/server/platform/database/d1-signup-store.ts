import type { SignupCommand, SignupStore } from '../../accounts/signup-store'
import { ledgerStatements } from '../../credits'
import { bindReferralStatement } from './d1-referral-ledger'
import { planSignup } from '../../signup-policy'
import type { UserRow } from '../../types'
import { isCheckViolation } from './errors'

const identity = `SELECT * FROM users WHERE (google_sub IS NOT NULL AND google_sub = ?1) OR email = ?2
  ORDER BY CASE WHEN google_sub = ?1 THEN 0 ELSE 1 END LIMIT 1`
const fields = ['email', 'google_sub', 'status', 'name', 'avatar_url', 'role', 'last_login_at'] as const

/** 仅身份唯一键允许重读，主键、邀请及赠送故障均保留原始异常。 */
function identityConflict(error: unknown) {
  return error instanceof Error && /^(?:D1_ERROR: )?UNIQUE constraint failed: users\.(?:email|google_sub)(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(error.message)
}

/** 用户、注册权益和邀请关系同批提交；预读只用于政策，批内断言才证明资格。 */
export function createD1SignupStore(db: D1Database): SignupStore {
  return { async signup(command: SignupCommand) {
    const email = command.profile.email.trim().toLowerCase()
    for (let attempt = 0; ; attempt++) {
      const existing = await db.prepare(identity).bind(command.profile.googleSub, email).first<UserRow>()
      const returning = Boolean(await db.prepare('SELECT 1 AS hit FROM deleted_accounts WHERE email_hash=?').bind(command.deletedEmailHash).first())
      const plan = planSignup(command, { existing, returning })
      const user = plan.user
      // 再查完整身份优先级，防止预读后出现同 sub 的另一账号。
      const chosen = `SELECT id FROM (${identity})`
      const proof = existing
        ? db.prepare(`INSERT INTO account_guard(ok) SELECT (${chosen}) IS ?3 AND EXISTS
          (SELECT 1 FROM users WHERE id=?3 AND ${fields.map((f, i) => `${f} IS ?${i + 4}`).join(' AND ')})`)
          .bind(command.profile.googleSub, email, existing.id, ...fields.map(f => existing[f]))
        : db.prepare(`INSERT INTO account_guard(ok) SELECT NOT EXISTS (${identity}) AND
          EXISTS(SELECT 1 FROM deleted_accounts WHERE email_hash=?3) = ?4`)
          .bind(command.profile.googleSub, email, command.deletedEmailHash, returning ? 1 : 0)
      const statements = [proof, db.prepare('DELETE FROM account_guard')]
      if (plan.kind === 'existing') {
        statements.push(db.prepare('UPDATE users SET name=?,avatar_url=?,google_sub=?,role=?,last_login_at=? WHERE id=?')
          .bind(user.name, user.avatar_url, user.google_sub, user.role, user.last_login_at, user.id))
      } else {
        statements.push(db.prepare(`INSERT INTO users(id,email,name,avatar_url,google_sub,role,status,credits,locale,country,
          signup_source,signup_medium,signup_campaign,signup_device,attribution,created_at,last_login_at)
          VALUES (?,?,?,?,?,?,'active',0,?,?,?,?,?,?,?,?,?)`)
          .bind(user.id, user.email, user.name, user.avatar_url, user.google_sub, user.role, user.locale, user.country,
            user.signup_source, user.signup_medium, user.signup_campaign, user.signup_device, user.attribution, user.created_at, user.last_login_at))
        if (plan.referral) statements.push(bindReferralStatement(db, user.id, plan.referral, command.now))
        if (plan.bonus) statements.push(...ledgerStatements(db, plan.bonus))
      }
      try { await db.batch(statements) } catch (error) {
        if (attempt < 2 && (isCheckViolation(error, 'account_snapshot_guard') || identityConflict(error))) continue
        throw error
      }
      const saved = await db.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first<UserRow>()
      if (!saved) throw new Error('Signup account disappeared after commit')
      return saved
    }
  } }
}
