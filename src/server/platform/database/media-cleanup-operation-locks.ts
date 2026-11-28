import type { RuntimeDatabase } from './contracts'

/** 清理操作独立命名空间，认领及后继捕获/完成按同一计划串行。 */
export function mediaCleanupOperationLockKey(operationId: string) {
  return `media-cleanup:${operationId}`
}

/** 操作事务锁先于报告及媒体锁；本阶段不获取账户锁。 */
export async function lockMediaCleanupOperation(database: RuntimeDatabase, operationId: string) {
  await database.execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [mediaCleanupOperationLockKey(operationId)])
}
