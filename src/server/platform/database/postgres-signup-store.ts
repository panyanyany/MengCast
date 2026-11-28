import type { PoolClient } from 'pg'
import { site } from '../../../config/site'
import type { SignupCommand, SignupStore } from '../../accounts/signup-store'
import { planSignup } from '../../signup-policy'
import type { UserRow } from '../../types'
import { lockAccountIdentities } from './account-identity-locks'
import { lockPostgresAccounts } from './account-locks'
import type { RuntimeDatabase } from './contracts'
import { applyPostgresLedger } from './postgres-credits'
import { withPostgresTransaction } from './postgres-transactions'

class ExpandIdentityLocks extends Error {
  constructor(readonly email: string) { super('Signup identity lock set changed') }
}
class InviterChanged extends Error {}
class IdentityChanged extends Error {}

/** sub 优先于邮箱；查询只能在身份锁齐后用于资格判定。 */
function findIdentity(db: RuntimeDatabase, command: SignupCommand) {
  return db.first<UserRow>(`SELECT * FROM users WHERE (google_sub IS NOT NULL AND google_sub=$1) OR email=$2
    ORDER BY CASE WHEN google_sub=$1 THEN 0 ELSE 1 END LIMIT 1`,
  [command.profile.googleSub, command.profile.email.trim().toLowerCase()])
}

/** 新账户先写零余额；权益只在账户锁和资格复核后落库。 */
async function insertUser(db: RuntimeDatabase, u: UserRow) {
  await db.execute(`INSERT INTO users(id,email,name,avatar_url,google_sub,role,status,credits,locale,country,
    signup_source,signup_medium,signup_campaign,signup_device,attribution,created_at,last_login_at)
    VALUES ($1,$2,$3,$4,$5,$6,'active',0,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
  [u.id,u.email,u.name,u.avatar_url,u.google_sub,u.role,u.locale,u.country,u.signup_source,u.signup_medium,
    u.signup_campaign,u.signup_device,u.attribution,u.created_at,u.last_login_at])
}

/** 身份定位、账户资格、注册权益和邀请关系在同一专用事务提交。 */
export function createPostgresSignupStore(pool: { connect(): Promise<PoolClient> }): SignupStore {
  return { async signup(command) {
    const keys = [`email:${command.profile.email.trim().toLowerCase()}`]
    if (command.profile.googleSub !== null) keys.push(`sub:${command.profile.googleSub}`)
    for (let attempt = 0; ; attempt++) {
      try {
        return await withPostgresTransaction(pool, async db => {
          await lockAccountIdentities(db, keys)
          let existing = await findIdentity(db, command)
          if (existing && !keys.includes(`email:${existing.email}`)) throw new ExpandIdentityLocks(existing.email)
          const isNew = !existing
          // 插入的是尚未对其它事务可见的新行，不与既有账户争用逆序行锁。
          if (isNew) await insertUser(db, planSignup(command, { existing: null, returning: false }).user)
          const inviter = isNew && command.profile.referral
            ? await db.first<{ id: string }>('SELECT id FROM users WHERE referral_code=$1', [command.profile.referral.code]) : null
          const id = existing?.id ?? command.id
          await lockPostgresAccounts(db, [id, ...(inviter ? [inviter.id] : [])])
          if (!isNew) existing = await findIdentity(db, command)
          if (!isNew && existing && !keys.includes(`email:${existing.email}`)) throw new ExpandIdentityLocks(existing.email)
          if (!isNew && existing?.id !== id) throw new IdentityChanged('Signup identity owner changed while waiting for lock')
          const returning = Boolean(await db.first('SELECT 1 FROM deleted_accounts WHERE email_hash=$1', [command.deletedEmailHash]))
          const plan = planSignup(command, { existing, returning })
          const user = plan.user
          if (plan.kind === 'existing') {
            await db.execute('UPDATE users SET name=$1,avatar_url=$2,google_sub=$3,role=$4,last_login_at=$5 WHERE id=$6',
              [user.name,user.avatar_url,user.google_sub,user.role,user.last_login_at,user.id])
          } else {
            if (plan.referral) {
              const current = await db.first<{ id: string; status: string }>('SELECT id,status FROM users WHERE referral_code=$1', [plan.referral.code])
              if (current?.id !== inviter?.id) throw new InviterChanged('Signup inviter changed while waiting for lock')
              if (current?.status === 'active' && current.id !== id) {
                const count = await db.first<{ n: number }>('SELECT COUNT(*)::int AS n FROM referrals WHERE inviter_id=$1 AND ip_hash=$2', [current.id,plan.referral.ipHash])
                const full = plan.referral.ipHash !== null && count!.n >= site.referralMaxPerIp
                await db.execute(`INSERT INTO referrals(invitee_id,inviter_id,ip_hash,status,reject_reason,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
                  [id,current.id,plan.referral.ipHash,full ? 'rejected' : 'pending',full ? 'ip_limit' : null,command.now])
              }
            }
            if (plan.bonus) await applyPostgresLedger(db, plan.bonus, command.now)
          }
          const saved = await db.first<UserRow>('SELECT * FROM users WHERE id=$1', [id])
          if (!saved) throw new Error('Signup account disappeared before commit')
          return saved
        })
      } catch (error) {
        // 仅内部锁集合变化可重开事务；未知约束和原始堆栈不转换为幂等。
        if (attempt >= 2) throw error
        if (error instanceof ExpandIdentityLocks) { keys.push(`email:${error.email}`); continue }
        if (error instanceof InviterChanged || error instanceof IdentityChanged) continue
        throw error
      }
    }
  } }
}
