import type { PoolClient } from 'pg'
import type { EmailOutboxEnqueueRow, EmailOutboxStore } from '../../email-outbox-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase } from './postgres'
import { withPostgresTransaction } from './postgres-transactions'

const columns = 'id,dedupe_key,template,to_email,user_id,locale,params,status,last_error,next_attempt_at,created_at'
/** 状态仅由可信配置决定；参数由业务序列化，存储不解析、不渲染。 */
function values(row: EmailOutboxEnqueueRow, configured: boolean, now: string) {
  return [row.id, row.dedupeKey, row.template, row.toEmail, row.userId, row.locale, row.params,
    configured ? 'pending' : 'skipped', configured ? null : 'email_not_configured', now, now]
}

/** 单UPDATE领取并返回行；只按不可复用身份写回，attempts重置不产生ABA授权。 */
function createLeaseStore(database: RuntimeDatabase, markers: readonly string[]): Pick<EmailOutboxStore, 'claim' | 'finish'> {
  const [a, b, c, d, e, f] = markers
  return {
    claim({ id, claim, now }) {
      const until = new Date(Date.parse(now) + 5 * 60_000).toISOString()
      return database.first(`UPDATE email_outbox SET attempts=attempts+1,delivery_claim=${a},next_attempt_at=${b}
        WHERE id=${c} AND status='pending' AND next_attempt_at<=${d} RETURNING *`, [claim, until, id, now])
    },
    async finish({ id, claim, now, result }) {
      const changed = result.status === 'sent'
        ? await database.execute(`UPDATE email_outbox SET status='sent',subject=${a},provider_message_id=${b},last_error=NULL,sent_at=${c},delivery_claim=NULL
            WHERE id=${d} AND status='pending' AND delivery_claim=${e}`, [result.subject, result.messageId, now, id, claim])
        : await database.execute(`UPDATE email_outbox SET status=${a},subject=COALESCE(${b},subject),last_error=${c},next_attempt_at=COALESCE(${d},next_attempt_at),delivery_claim=NULL
            WHERE id=${e} AND status='pending' AND delivery_claim=${f}`, [result.status, result.subject, result.error, result.retryAt, id, claim])
      return changed.changes > 0
    },
  }
}

/** 候选只是可重试集合；保留期按创建时间严格删除，不把查询或重置当作发送成功。 */
function createMaintenanceStore(database: RuntimeDatabase, markers: readonly string[]): Pick<EmailOutboxStore, 'dueIds' | 'purge' | 'reset'> {
  const [a, b] = markers
  return {
    async dueIds(now) {
      const rows = await database.query<{ id: string }>(`SELECT id FROM email_outbox WHERE status='pending' AND next_attempt_at<=${a} ORDER BY next_attempt_at LIMIT 50`, [now])
      return rows.map(row => row.id)
    },
    async purge(now) {
      const cutoff = new Date(Date.parse(now) - 30 * 86400_000).toISOString()
      return (await database.execute(`DELETE FROM email_outbox WHERE created_at<${a}`, [cutoff])).changes
    },
    async reset({ id, now }) {
      return (await database.execute(`UPDATE email_outbox SET status='pending',attempts=0,last_error=NULL,next_attempt_at=${a},delivery_claim=NULL
        WHERE id=${b} AND status IN ('failed','skipped')`, [now, id])).changes > 0
    },
  }
}

/** D1原生batch整批提交；仅dedupe_key冲突可忽略，RETURNING确认真正新增身份。 */
export function createD1EmailOutboxStore(database: D1Database): EmailOutboxStore {
  const native = createD1Database(database), markers = ['?', '?', '?', '?', '?', '?']
  return {
    ...createLeaseStore(native, markers), ...createMaintenanceStore(native, markers),
    async enqueue({ rows, configured, now }) {
      if (!rows.length) return []
      const results = await database.batch<{ id: string }>(rows.map(row => database.prepare(
        `INSERT INTO email_outbox(${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(dedupe_key) DO NOTHING RETURNING id`,
      ).bind(...values(row, configured, now))))
      return configured ? results.flatMap(result => result.results.map(row => row.id)) : []
    },
  }
}

/** PG整批使用同一专用连接事务；未知尾约束原样抛出并回滚全部新增行。 */
export function createPostgresEmailOutboxStore(pool: { connect(): Promise<PoolClient> }): EmailOutboxStore {
  const markers = ['$1', '$2', '$3', '$4', '$5', '$6']
  // 单语句操作复用本地连接生命周期，不新增通用仓库或事务；驱动错误直接交回调用方。
  async function withConnection<T>(work: (database: RuntimeDatabase) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    try { return await work(createPostgresDatabase(client)) }
    finally { client.release() }
  }
  return {
    claim: command => withConnection(database => createLeaseStore(database, markers).claim(command)),
    finish: command => withConnection(database => createLeaseStore(database, markers).finish(command)),
    dueIds: now => withConnection(database => createMaintenanceStore(database, markers).dueIds(now)),
    purge: now => withConnection(database => createMaintenanceStore(database, markers).purge(now)),
    reset: command => withConnection(database => createMaintenanceStore(database, markers).reset(command)),
    async enqueue({ rows, configured, now }) {
      if (!rows.length) return []
      return withPostgresTransaction(pool, async database => {
        const ids: string[] = []
        for (const row of rows) {
          const inserted = await database.first<{ id: string }>(
            `INSERT INTO email_outbox(${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT(dedupe_key) DO NOTHING RETURNING id`, values(row, configured, now))
          if (inserted && configured) ids.push(inserted.id)
        }
        return ids
      })
    },
  }
}
