import type { NotificationQueryStore, NotificationRecipient, NotificationReminderStore } from '../../notification-query-store'
import type { GenerationRow, OrderRow, TakedownRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 三个独立普通查询保留原行值；通知资格和发送由共用服务决定。 */
function createNotificationQueryStore(database: RuntimeDatabase, marker: '?' | '$1'): NotificationQueryStore & NotificationReminderStore {
  return {
    async dueReminders({ dueBefore, takedownId }) {
      // 保留原truthy可选ID政策，所有外部值绑定，普通读取不声明锁或快照。
      return database.query<TakedownRow>(`SELECT * FROM takedown_requests
        WHERE status='open' AND reminder_stage<2 AND due_at<=${marker}
        ${takedownId ? `AND id=${marker === '?' ? '?' : '$2'}` : ''} ORDER BY due_at LIMIT 50`,
      [dueBefore, ...(takedownId ? [takedownId] : [])])
    },
    async advanceReminder({ id, stage }) {
      // UPDATE本身在锁等待后重查资格；迟到的旧阶段不能覆盖已推进的值。
      const result = await database.execute(`UPDATE takedown_requests SET reminder_stage=${marker}
        WHERE id=${marker === '?' ? '?' : '$2'} AND reminder_stage<${marker === '?' ? '?' : '$3'}`, [stage, id, stage])
      return result.changes > 0
    },
    generationById: (id) => database.first<GenerationRow>(`SELECT * FROM generations WHERE id=${marker}`, [id]),
    paidOrderById: (id) => database.first<OrderRow>(`SELECT * FROM orders WHERE id=${marker} AND status='paid'`, [id]),
    activeRecipient: (userId) => database.first<NotificationRecipient>(`SELECT id,email,locale FROM users WHERE id=${marker} AND status='active'`, [userId]),
  }
}
/** D1原生装配，不接收环境、模板或发送能力。 */
export function createD1NotificationQueryStore(database: D1Database): NotificationQueryStore & NotificationReminderStore {
  return createNotificationQueryStore(createD1Database(database), '?')
}
/** PostgreSQL使用自身参数绑定，不模拟D1或转换原始数值字段。 */
export function createPostgresNotificationQueryStore(connection: PostgresConnection): NotificationQueryStore & NotificationReminderStore {
  return createNotificationQueryStore(createPostgresDatabase(connection), '$1')
}
