import type { AdminReferralQueryStore, AdminReferralTotals, AdminReferralLeader, AdminReferralRecent } from '../../admin-referral-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

type Counts = Record<keyof AdminReferralTotals, unknown>
/** 只转换这组聚合，保留全局PG int8/numeric解析政策及空集零。 */
function numbers(row: Counts): AdminReferralTotals {
  return { invited: Number(row.invited), rewarded: Number(row.rewarded), reversed: Number(row.reversed), rejected: Number(row.rejected), credits: Number(row.credits) }
}
/** 普通三次原生读取不承诺财务快照；INNER JOIN与展示上限保持原统计语义。 */
function createAdminReferralQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): AdminReferralQueryStore {
  const marker = dialect === 'd1' ? '?' : '$1'
  return {
    async readStats(since) {
      const leaders = await database.query<Omit<AdminReferralLeader, keyof AdminReferralTotals> & Counts>(`SELECT r.inviter_id AS "userId",u.email,u.referral_code AS code,COUNT(*) AS invited,
        SUM(CASE WHEN r.status='rewarded' THEN 1 ELSE 0 END) AS rewarded,
        SUM(CASE WHEN r.status='reversed' THEN 1 ELSE 0 END) AS reversed,
        SUM(CASE WHEN r.status='rejected' THEN 1 ELSE 0 END) AS rejected,
        COALESCE(SUM(CASE WHEN r.status='rewarded' THEN r.reward_credits ELSE 0 END),0) AS credits,MAX(r.created_at) AS "lastAt"
        FROM referrals r JOIN users u ON u.id=r.inviter_id WHERE r.created_at>=${marker}
        GROUP BY r.inviter_id,u.email,u.referral_code ORDER BY rewarded DESC,invited DESC,"lastAt" DESC LIMIT 50`, [since])
      const recent = await database.query<AdminReferralRecent>(`SELECT r.invitee_id AS "inviteeId",invitee.email AS "inviteeEmail",r.inviter_id AS "inviterId",inviter.email AS "inviterEmail",
        r.status,r.reject_reason AS "rejectReason",r.reward_order_id AS "orderId",r.reward_credits AS credits,r.created_at AS "createdAt"
        FROM referrals r JOIN users invitee ON invitee.id=r.invitee_id JOIN users inviter ON inviter.id=r.inviter_id
        WHERE r.created_at>=${marker} ORDER BY r.created_at DESC LIMIT 50`, [since])
      const totals = await database.first<Counts>(`SELECT COUNT(*) AS invited,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN 1 ELSE 0 END),0) AS rewarded,
        COALESCE(SUM(CASE WHEN status='reversed' THEN 1 ELSE 0 END),0) AS reversed,
        COALESCE(SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END),0) AS rejected,
        COALESCE(SUM(CASE WHEN status='rewarded' THEN reward_credits ELSE 0 END),0) AS credits FROM referrals WHERE created_at>=${marker}`, [since])
      return { leaders: leaders.map(row => ({ ...row, ...numbers(row) })), recent, totals: numbers(totals!) }
    },
  }
}
/** D1原生后台统计，不承载邀请绑定或积分奖励写入。 */
export function createD1AdminReferralQueryStore(database: D1Database): AdminReferralQueryStore {
  return createAdminReferralQueryStore(createD1Database(database), 'd1')
}
/** PostgreSQL原生统计，不接Env或全局类型解析设置。 */
export function createPostgresAdminReferralQueryStore(connection: PostgresConnection): AdminReferralQueryStore {
  return createAdminReferralQueryStore(createPostgresDatabase(connection), 'postgres')
}
