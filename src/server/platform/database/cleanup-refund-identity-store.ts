import type { CleanupRefundIdentityStore } from '../../cleanup-refund'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'
import type { RuntimeDatabase } from './contracts'

type IdentityRow = { userId: string; userStatus: string } & (
  { generationId: null; generationUserId: null; generationStatus: null; refunded: null; removedAt: null }
  | { generationId: string; generationUserId: string; generationStatus: string; refunded: number; removedAt: string | null }
)

/** 单条LEFT JOIN保留错owner及真实NULL；后继服务自行核资格，不跨调用声称同快照。 */
function createIdentityStore(database: RuntimeDatabase, marker: '?' | '$'): CleanupRefundIdentityStore {
  return {
    async readIdentity(generationId, userId) {
      const row = await database.first<IdentityRow>(`SELECT u.id AS "userId",u.status AS "userStatus",g.id AS "generationId",
        g.user_id AS "generationUserId",g.status AS "generationStatus",g.refunded,g.removed_at AS "removedAt"
        FROM users u LEFT JOIN generations g ON g.id=${marker === '?' ? '?' : '$1'}
        WHERE u.id=${marker === '?' ? '?' : '$2'}`, [generationId, userId])
      if (!row) return null
      return {
        user: { id: row.userId, status: row.userStatus },
        generation: row.generationId === null ? null : {
          id: row.generationId, userId: row.generationUserId, status: row.generationStatus,
          refunded: row.refunded, removedAt: row.removedAt,
        },
      }
    },
  }
}

/** Workers使用真实D1能力，不接收环境或执行退款。 */
export function createD1CleanupRefundIdentityStore(database: D1Database): CleanupRefundIdentityStore {
  return createIdentityStore(createD1Database(database), '?')
}

/** PG使用普通原生查询，不额外取得事务或媒体锁。 */
export function createPostgresCleanupRefundIdentityStore(connection: PostgresConnection): CleanupRefundIdentityStore {
  return createIdentityStore(createPostgresDatabase(connection), '$')
}
