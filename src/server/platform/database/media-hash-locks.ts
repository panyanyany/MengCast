import type { RuntimeDatabase } from './contracts'

/** 媒体哈希使用独立命名空间，上传与下架必须按同一键互斥。 */
export function mediaHashLockKey(sha256: string) { return `media-hash:${sha256}` }
/** 仅取得事务级锁；调用方先取得账户锁，清理认领不反向获取账户锁。 */
export async function lockMediaHashes(database: RuntimeDatabase, hashes: readonly string[]) {
  for (const hash of [...new Set(hashes)].sort()) {
    await database.execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [mediaHashLockKey(hash)])
  }
}
