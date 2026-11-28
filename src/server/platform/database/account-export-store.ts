import type { AccountExportStore, ExportSections, ExportRow } from '../../accounts/export-store'
export type { AccountExportStore, ExportSections, ExportRow } from '../../accounts/export-store'
import type { PoolClient } from 'pg'
import { withPostgresTransaction } from './postgres-transactions'

/** 固定投影只选择平台参数标记；别名显式引用，保持两端 JSON 字段完全一致。 */
function queries(marker: '?1' | '$1') { return {
  account: `SELECT id, email, name, avatar_url AS "avatarUrl", status, credits, locale, country, created_at AS "createdAt",
      last_login_at AS "lastLoginAt", signup_source AS "signupSource", signup_medium AS "signupMedium",
      signup_campaign AS "signupCampaign", signup_device AS "signupDevice", attribution, referral_code AS "referralCode"
    FROM users WHERE id = ${marker}`,
  sessions: `SELECT created_at AS "createdAt", expires_at AS "expiresAt", user_agent AS "userAgent", ip
    FROM sessions WHERE user_id = ${marker} ORDER BY created_at`,
  orders: `SELECT id, provider, provider_order_id AS "providerOrderId", package_id AS "packageId", credits,
      amount_cents AS "amountCents", currency, status, paid_amount_cents AS "paidAmountCents", paid_currency AS "paidCurrency",
      refunded_amount_cents AS "refundedAmountCents", refunded_credits AS "refundedCredits", source, medium, campaign,
      country, device, attribution, created_at AS "createdAt", paid_at AS "paidAt", refunded_at AS "refundedAt"
    FROM orders WHERE user_id = ${marker} ORDER BY created_at`,
  subscriptions: `SELECT id, provider, plan_id AS "planId", interval, credits_per_month AS "creditsPerMonth", amount_cents AS "amountCents",
      currency, status, cancel_at_period_end AS "cancelAtPeriodEnd", current_period_start AS "currentPeriodStart",
      current_period_end AS "currentPeriodEnd", created_at AS "createdAt", ended_at AS "endedAt"
    FROM subscriptions WHERE user_id = ${marker} ORDER BY created_at`,
  creditLedger: `SELECT delta, reason, ref_id AS "refId", note, created_at AS "createdAt"
    FROM credit_ledger WHERE user_id = ${marker} ORDER BY created_at, id`,
  creditGrants: `SELECT source, amount, remaining, expires_at AS "expiresAt", created_at AS "createdAt"
    FROM credit_grants WHERE user_id = ${marker} ORDER BY created_at, id`,
  referredBy: `SELECT status, created_at AS "createdAt" FROM referrals WHERE invitee_id = ${marker}`,
  referralsSent: `SELECT status, reject_reason AS "rejectReason", reward_credits AS "rewardCredits", created_at AS "createdAt",
      rewarded_at AS "rewardedAt", reversed_at AS "reversedAt"
    FROM referrals WHERE inviter_id = ${marker} ORDER BY created_at`,
  uploads: `SELECT id, content_type AS "contentType", size_bytes AS "sizeBytes", sha256, created_at AS "createdAt", expired_at AS "expiredAt"
    FROM uploads WHERE user_id = ${marker} ORDER BY created_at`,
  generations: `SELECT id, template_id AS "templateId", duration_id AS "durationId", duration_seconds AS "durationSeconds",
      credits_cost AS "creditsCost", upload_id AS "uploadId", status, error_code AS "errorCode", refunded,
      created_at AS "createdAt", completed_at AS "completedAt", expired_at AS "expiredAt", removed_at AS "removedAt",
      share_id AS "shareId", shared_at AS "sharedAt"
    FROM generations WHERE user_id = ${marker} ORDER BY created_at`,
  contactMessages: `SELECT id, email, topic, message, status, created_at AS "createdAt"
    FROM contact_messages WHERE user_id = ${marker} ORDER BY created_at`,
  takedownRequests: `SELECT id, reporter_name AS "reporterName", reporter_email AS "reporterEmail", content_ref AS "contentRef",
      reason, details, is_depicted AS "isDepicted", status, resolution_note AS "resolutionNote", created_at AS "createdAt",
      resolved_at AS "resolvedAt"
    FROM takedown_requests WHERE reporter_user_id = ${marker} ORDER BY created_at`,
  emails: `SELECT template, to_email AS "toEmail", subject, status, created_at AS "createdAt", sent_at AS "sentAt"
    FROM email_outbox WHERE user_id = ${marker} ORDER BY created_at`,
} as const }

/** D1 保留单批快照，所有查询限定本人身份，投影排除内部秘密。 */
export function createD1AccountExportStore(db: D1Database): AccountExportStore {
  return { async snapshot(userId) {
    const statements = queries('?1'), names = Object.keys(statements) as Array<keyof typeof statements>
    const results = await db.batch<ExportRow>(names.map(name => db.prepare(statements[name]).bind(userId)))
    return Object.fromEntries(names.map((name, i) => [name, results[i]!.results])) as ExportSections
  } }
}

/** 同一专用连接以只读可重复读事务读取，跨 section 不能混入并发提交的新状态。 */
export function createPostgresAccountExportStore(pool: { connect(): Promise<PoolClient> }): AccountExportStore {
  return { snapshot(userId) { return withPostgresTransaction(pool, async db => {
    await db.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const statements = queries('$1'), sections: Partial<ExportSections> = {}
    for (const name of Object.keys(statements) as Array<keyof typeof statements>) sections[name] = await db.query<ExportRow>(statements[name], [userId])
    return sections as ExportSections
  }) } }
}
