import type { MediaRetentionCandidateStore } from '../../media-retention-candidate-store'
import { createD1Database } from './d1'

/** 原生只读到期候选；返回值不授权删除，来源资格仍由后续认领重核。 */
export function createD1MediaRetentionCandidateStore(database: Pick<D1Database, 'prepare'>): MediaRetentionCandidateStore {
  const db = createD1Database(database)
  return {
    async uploads({ eligibleBefore, limit, userId }) {
      const rows = await db.query<{ id: string }>(`SELECT u.id FROM uploads u
        WHERE u.expired_at IS NULL AND u.created_at<?
          AND NOT EXISTS (SELECT 1 FROM generations g WHERE g.upload_id=u.id AND g.status IN ('queued','processing'))
          ${userId === undefined ? '' : 'AND u.user_id=?'}
        ORDER BY u.created_at,u.id LIMIT ?`, userId === undefined ? [eligibleBefore, limit] : [eligibleBefore, userId, limit])
      return rows.map(row => row.id)
    },
    async outputs({ eligibleBefore, limit, userId }) {
      const rows = await db.query<{ id: string }>(`SELECT g.id FROM generations g
        WHERE g.status='succeeded' AND g.completed_at<? AND g.output_r2_key IS NOT NULL
          AND g.removed_at IS NULL AND g.expired_at IS NULL
          ${userId === undefined ? '' : 'AND g.user_id=?'}
        ORDER BY g.completed_at,g.id LIMIT ?`, userId === undefined ? [eligibleBefore, limit] : [eligibleBefore, userId, limit])
      return rows.map(row => row.id)
    },
  }
}
