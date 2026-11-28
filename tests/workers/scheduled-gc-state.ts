import { expect } from 'vitest'

/** 小清单每轮各一页抵达NULL尾游标；期望来自独立合同，不从实际结果回填。 */
export function scheduledGcState(revision: number) {
  return ['outputs/', 'uploads/'].map(prefix => ({ prefix, cursor: null, revision }))
}

/** scheduled异常可先返回；采集完整业务快照前等待两个持久游标精确到达本轮。 */
export async function waitScheduledGcState(database: Pick<D1Database, 'prepare'>, revision: number) {
  await expect.poll(async () => (await database.prepare(
    'SELECT prefix,cursor,revision FROM media_gc_state ORDER BY prefix',
  ).all()).results, { timeout: 8000 }).toEqual(scheduledGcState(revision))
}
