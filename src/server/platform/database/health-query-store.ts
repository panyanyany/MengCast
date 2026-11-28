import { EXCLUDED_FAILURES, PROVIDER_ACCOUNT_ERRORS, type HealthQueryStore } from '../../health-query-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

type Count = { n: unknown }
type ErrorCount = Count & { error_code: string | null }
/** 仅转换具体聚合结果，不改变全局PG解析器或原始业务行。 */
function errorSummary(rows: ErrorCount[]) {
  return rows.length ? rows.map(row => `${row.error_code ?? 'unknown'} ×${Number(row.n)}`).join(', ') : null
}
/** 十个普通查询不承诺同一快照；统计窗口和邮件阈值由业务传入。 */
function createHealthQueryStore(database: RuntimeDatabase, dialect: 'd1' | 'postgres'): HealthQueryStore {
  const p = (index: number) => dialect === 'd1' ? '?' : `$${index}`
  const finishedSince = `updated_at>=${p(1)} AND completed_at>=${p(2)}`
  const excluded = EXCLUDED_FAILURES.map((_, i) => p(i+3)).join(',')
  const accountCodes = PROVIDER_ACCOUNT_ERRORS.map((_, i) => p(i+3)).join(',')
  const reviewWhere = `e.status IN ('orphan','mismatch') AND e.created_at>=${p(1)}
    AND (e.status='orphan' OR NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=e.order_id AND o.status IN ('paid','refunded')))`
  return {
    async readHealthStats(w) {
      const [finished, topErrors, deadLetters, accountErrors, backlog, webhooks, latest, reviews, review, emails] = await Promise.all([
        database.first<{ finished: unknown; failed: unknown }>(`SELECT COUNT(*) AS finished,
          COALESCE(SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) AS failed FROM generations
          WHERE status IN ('succeeded','failed') AND ${finishedSince} AND COALESCE(error_code,'') NOT IN (${excluded})`,
        [w.generationSince,w.generationSince,...EXCLUDED_FAILURES]),
        database.query<ErrorCount>(`SELECT error_code,COUNT(*) AS n FROM generations
          WHERE status='failed' AND ${finishedSince} AND COALESCE(error_code,'') NOT IN (${excluded})
          GROUP BY error_code ORDER BY n DESC LIMIT 3`,[w.generationSince,w.generationSince,...EXCLUDED_FAILURES]),
        database.first<Count>(`SELECT COUNT(*) AS n FROM generations WHERE status='failed' AND ${finishedSince} AND error_code='dead_letter'`,[w.deadLetterSince,w.deadLetterSince]),
        database.query<ErrorCount>(`SELECT error_code,COUNT(*) AS n FROM generations WHERE status='failed' AND ${finishedSince}
          AND error_code IN (${accountCodes}) GROUP BY error_code ORDER BY n DESC`,[w.providerAccountSince,w.providerAccountSince,...PROVIDER_ACCOUNT_ERRORS]),
        database.first<Count>(`SELECT COUNT(*) AS n FROM generations WHERE status IN ('queued','processing') AND created_at<${p(1)}`,[w.backlogBefore]),
        database.first<Count>(`SELECT COUNT(*) AS n FROM payment_events WHERE status='failed' AND created_at>=${p(1)}`,[w.webhookSince]),
        database.first<{ provider: string; event_type: string; error: string | null }>(`SELECT provider,event_type,error FROM payment_events
          WHERE status='failed' AND created_at>=${p(1)} ORDER BY created_at DESC LIMIT 1`,[w.webhookSince]),
        database.first<Count>(`SELECT COUNT(*) AS n FROM payment_events e WHERE ${reviewWhere}`,[w.reviewSince]),
        database.first<{ provider: string; event_type: string; status: string; order_id: string | null; error: string | null }>(
          `SELECT e.provider,e.event_type,e.status,e.order_id,e.error FROM payment_events e WHERE ${reviewWhere} ORDER BY e.created_at DESC LIMIT 1`,[w.reviewSince]),
        database.first<Count>(`SELECT COUNT(*) AS n FROM email_outbox WHERE created_at>=${p(1)} AND template!='admin_alert'
          AND (status='failed' OR (status='pending' AND attempts>=${p(2)}))`,[w.emailSince,w.emailStuckAttempts]),
      ])
      return {
        generations: { finished: Number(finished!.finished), failed: Number(finished!.failed), topErrors: errorSummary(topErrors) },
        deadLetters: Number(deadLetters!.n),
        providerAccount: { count: accountErrors.reduce((sum,row) => sum+Number(row.n),0), detail: errorSummary(accountErrors) },
        backlog: Number(backlog!.n),
        webhookFailures: { count: Number(webhooks!.n), latest: latest ? `${latest.provider} ${latest.event_type}: ${latest.error ?? ''}`.slice(0,300) : null },
        paymentReview: { count: Number(reviews!.n), latest: review ? `${review.provider} ${review.event_type} ${review.status}${review.order_id ? ` ${review.order_id}` : ''}: ${review.error ?? ''}`.slice(0,300) : null },
        emailFailures: Number(emails!.n),
      }
    },
  }
}
/** D1统计不接Env、余额探测或发信能力。 */
export function createD1HealthQueryStore(database: D1Database): HealthQueryStore {
  return createHealthQueryStore(createD1Database(database),'d1')
}
/** PostgreSQL绑定原生参数，CASE表达式兼容聚合布尔差异。 */
export function createPostgresHealthQueryStore(connection: PostgresConnection): HealthQueryStore {
  return createHealthQueryStore(createPostgresDatabase(connection),'postgres')
}
