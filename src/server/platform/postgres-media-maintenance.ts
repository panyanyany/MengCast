import { sweepHandoff } from '../handoff'
import { createHandoffStore } from './database/handoff-store'
import { createPostgresDatabase } from './database/postgres'
import type { Pool } from 'pg'
import type { StorageCapability } from './contracts'
import type { ObjectListCapability } from './storage'
import { createPostgresMediaRetention } from './database/media-retention'
import { createPostgresMediaGcStore } from './database/postgres-media-gc-store'
import { runMediaRetention } from '../media-retention'
import { mediaRetentionInput } from '../retention'
import { runMediaGcPage } from '../media-gc'

/** 原生宿主明确持有资源；本人扫除只限定retention，GC只供全站调度。 */
export function createPostgresMediaMaintenance(pool: Pool,
  storage: Pick<StorageCapability, 'delete'> & ObjectListCapability) {
  const gc = { store: createPostgresMediaGcStore(pool), storage }
  return {
    async sweepMedia(options: { now: number; userId?: string }) {
      const deps = createPostgresMediaRetention(pool, storage, { userId: options.userId })
      // 两种责任独立启动，一方失败也不能阻止另一方清理；失败仍交给宿主诊断。
      const [retention, handoff] = await Promise.allSettled([
        runMediaRetention(deps, mediaRetentionInput(options.now)),
        options.userId ? Promise.resolve(0) : sweepHandoff({ store: createHandoffStore(createPostgresDatabase(pool), 'postgres'), objects: storage }, options.now),
      ])
      if (retention.status === 'rejected') {
        if (handoff.status === 'rejected') throw new AggregateError([retention.reason,handoff.reason],'Media maintenance failed')
        throw retention.reason
      }
      if (handoff.status === 'rejected') throw handoff.reason
      return retention.value
    },
    /** 两前缀各一页，沿默认Workers错误隔离；失败不推进本前缀游标。 */
    async collectGarbage() {
      const failures: unknown[] = []
      for (const prefix of ['uploads/', 'outputs/'] as const) {
        try { await runMediaGcPage(gc, prefix) } catch (error) { failures.push(error) }
      }
      if (failures.length) throw new AggregateError(failures, 'PostgreSQL media GC failed')
    },
  }
}
