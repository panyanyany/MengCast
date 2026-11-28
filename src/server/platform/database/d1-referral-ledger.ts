import { site } from '#/config/site'
import type { SignupReferral } from '../../domain/referral'
import type { OrderRow } from '../../domain/rows'
import { clawbackStatements, ledgerStatements } from '../../credits'
import { referralRejection, referralWindow } from '../../referrals'
import { nowIso } from '../../util'

// 放进注册的 batch：邀请码不存在、邀请人不是 active 时不插入；同一 IP 已绑定到上限时记为 rejected（ip_limit）
export function bindReferralStatement(db: D1Database, inviteeId: string, referral: SignupReferral, now = nowIso()) {
  return db
    .prepare(
      `INSERT INTO referrals (invitee_id, inviter_id, ip_hash, status, reject_reason, created_at)
       SELECT ?1, id, ?2, CASE WHEN ip_full THEN 'rejected' ELSE 'pending' END, CASE WHEN ip_full THEN 'ip_limit' END, ?3
       FROM (SELECT u.id, (?2 IS NOT NULL AND (SELECT COUNT(*) FROM referrals r WHERE r.inviter_id = u.id AND r.ip_hash = ?2) >= ?4) AS ip_full
             FROM users u WHERE u.referral_code = ?5 AND u.status = 'active' AND u.id <> ?1)`,
    )
    .bind(inviteeId, referral.ipHash, now, site.referralMaxPerIp, referral.code)
}

// 付款入账时追加到同一个 batch。不符合条件时只把 pending 改成 rejected；符合时改成 rewarded 并断言是本订单改的
// （同一被邀请人两笔订单并发入账，后提交的断言失败，调用方去掉这些语句重试，只发一次）
export async function referralRewardStatements(
  db: D1Database,
  order: Pick<OrderRow, 'id' | 'user_id'>,
  credits: number,
  now = nowIso(),
) {
  const row = await db
    .prepare(
      `SELECT r.inviter_id, u.status AS inviter_status,
       (SELECT COUNT(*) FROM referrals x WHERE x.inviter_id = r.inviter_id AND x.rewarded_at > ?) AS recent
       FROM referrals r JOIN users u ON u.id = r.inviter_id WHERE r.invitee_id = ? AND r.status = 'pending'`,
    )
    .bind(referralWindow(now), order.user_id)
    .first<{ inviter_id: string; inviter_status: string; recent: number }>()
  if (!row) return []
  // 暂停期间付款的首单也记为 rejected（paused），恢复后不会拿第二单补发
  const reject = referralRejection(credits, row.inviter_status, row.recent)
  if (reject) {
    return [
      db
        .prepare(`UPDATE referrals SET status = 'rejected', reject_reason = ? WHERE invitee_id = ? AND status = 'pending'`)
        .bind(reject, order.user_id),
    ]
  }
  return [
    db
      .prepare(
        `UPDATE referrals SET status = 'rewarded', reward_order_id = ?, reward_credits = ?, rewarded_at = ?
         WHERE invitee_id = ? AND status = 'pending'`,
      )
      .bind(order.id, credits, now, order.user_id),
    // batch 执行时重查邀请人和额度；预读之后的并发变更必须触发专用重计划信号。
    db.prepare(`INSERT INTO referral_guard (ok) SELECT COUNT(*) = 1 FROM referrals r JOIN users u ON u.id=r.inviter_id
      WHERE r.invitee_id=? AND r.reward_order_id=? AND u.status='active'
      AND (SELECT COUNT(*) FROM referrals x WHERE x.inviter_id=r.inviter_id AND x.rewarded_at>?)<=?`)
      .bind(order.user_id, order.id, referralWindow(now), site.referralMonthlyCap),
    db.prepare('DELETE FROM referral_guard'),
    ...ledgerStatements(db, {
      userId: row.inviter_id,
      delta: credits,
      reason: 'referral',
      refId: order.id,
      idempotencyKey: `referral:${order.id}`,
    }),
  ]
}

// 退款时追加到同一个 batch：这笔订单发过邀请奖励就整笔回收（邀请人可能已经花掉，最多扣到 0）。
// 两笔退款并发时只有先提交的那笔能把 rewarded 改成 reversed，后一笔断言失败，调用方去掉这些语句重试
export async function referralClawbackStatements(db: D1Database, order: Pick<OrderRow, 'id'>, now = nowIso()) {
  const row = await db
    .prepare(`SELECT inviter_id, reward_credits FROM referrals WHERE reward_order_id = ? AND status = 'rewarded'`)
    .bind(order.id)
    .first<{ inviter_id: string; reward_credits: number }>()
  if (!row) return []
  return [
    db.prepare(`UPDATE referrals SET status = 'reversed', reversed_at = ? WHERE reward_order_id = ? AND status = 'rewarded'`).bind(now, order.id),
    db.prepare('INSERT INTO referral_guard (ok) SELECT changes() = 1'),
    db.prepare('DELETE FROM referral_guard'),
    ...clawbackStatements(db, {
      userId: row.inviter_id,
      maxAmount: row.reward_credits,
      reason: 'referral_refund',
      refId: order.id,
      idempotencyKey: `referral_refund:${order.id}`,
      preferRefId: order.id,
    }),
  ]
}

