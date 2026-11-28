import type { Pool } from 'pg'
import { findDuration, findStyle } from '#/config/site'
import { lockQueuedGeneration } from './postgres-generation-start-store'
import { withPostgresTransaction } from './postgres-transactions'

/** mock无需付费计划；同一账户→上传→任务锁内写齐确定请求，不能留下半启动状态。 */
export function createPostgresMockStartStore(pool: Pool) {
  return { startQueued(id: string, now: string) {
    return withPostgresTransaction(pool, async db => {
      const row = await lockQueuedGeneration(db, id)
      if (!row || row.provider !== 'mock') return false
      if (await db.first('SELECT generation_id FROM generation_submissions WHERE generation_id=$1 LIMIT 1', [id]))
        throw new Error('Mock generation cannot own a paid submission plan')
      const duration = findDuration(row.duration_id), style = findStyle(row.template_id)
      const source = duration ? style?.sources[duration.id] : undefined
      if (!source) throw new Error('Mock initial input is unavailable; deferred to creation timeout')
      const meta: unknown = row.provider_meta === null ? {} : JSON.parse(row.provider_meta)
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Invalid mock initial metadata')
      const time = Date.parse(now)
      if (!Number.isFinite(time)) throw new Error('Invalid mock start time')
      const result = await db.execute(`UPDATE generations SET status='processing',attempts=1,provider_request_id=$1,
        provider_meta=$2,started_at=$3,updated_at=$3 WHERE id=$4 AND status='queued' AND attempts=0`,
      [`mock_${id}`, JSON.stringify({ ...meta, readyAt: time + 3000, sourceKey: `templates/${source}` }), now, id])
      if (result.changes !== 1) throw new Error('Mock start invariant failed')
      return true
    })
  } }
}
