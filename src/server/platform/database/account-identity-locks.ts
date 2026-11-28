import type { RuntimeDatabase } from './contracts'

/** 注册与注销共用身份锁；邮箱与 sub 使用独立命名空间并按固定顺序取得。 */
export async function lockAccountIdentities(database: RuntimeDatabase, keys: readonly string[]) {
  for (const key of [...new Set(keys)].sort()) {
    await database.execute("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`account-identity:${key}`])
  }
}
