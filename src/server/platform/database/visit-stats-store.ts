import type { VisitStatsStore } from '../../visit-stats-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 联合键冲突时由数据库原子累加；限定计数列所属表，避免PG冲突语句歧义。 */
function createVisitStatsStore(database: RuntimeDatabase, markers: string): VisitStatsStore {
  return { async increment({ day, source, medium, country, device }) {
    await database.execute(`INSERT INTO visit_stats(day,source,medium,country,device,visits)
      VALUES (${markers},1) ON CONFLICT(day,source,medium,country,device)
      DO UPDATE SET visits=visit_stats.visits+1`, [day, source, medium, country, device])
  } }
}
/** D1只记录业务已分类的联合键，未知驱动错误保留原对象。 */
export function createD1VisitStatsStore(database: D1Database): VisitStatsStore {
  return createVisitStatsStore(createD1Database(database), '?,?,?,?,?')
}
/** PG使用原生绑定和单条UPSERT，不接收Env或客户端增量。 */
export function createPostgresVisitStatsStore(connection: PostgresConnection): VisitStatsStore {
  return createVisitStatsStore(createPostgresDatabase(connection), '$1,$2,$3,$4,$5')
}
