import type { GenerationPollStore } from '../../generations/poll-store'
import type { GenerationRow } from '../../types'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 原生单语句等待行锁后重核CAS；连接生命周期由宿主负责。 */
export function createPostgresGenerationPollStore(connection: PostgresConnection): GenerationPollStore {
  const db = createPostgresDatabase(connection)
  return {
    read(id) {
      return db.first<GenerationRow>('SELECT * FROM generations WHERE id=$1', [id])
    },
    async touchPending(c) {
      const result = await db.execute(`UPDATE generations SET updated_at=$6
        WHERE id=$1 AND user_id=$2 AND provider=$3 AND provider_request_id=$4
        AND provider_request_id<>'' AND attempts=$5 AND status='processing'
        AND removed_at IS NULL AND expired_at IS NULL`,
      [c.generationId, c.userId, c.provider, c.requestId, c.attempts, c.now])
      return result.changes > 0
    },
  }
}
