import { assertMediaGcPrefix, type MediaGcStore, type MediaGcPrefix } from './media-gc-store'
import { objectListPage, type ObjectListCapability } from './platform/storage'

export interface MediaGcDependencies {
  store: MediaGcStore
  storage: ObjectListCapability & { delete(key: string): Promise<void> }
}

/** 每轮每前缀仅一页；数据库游标不把外部删除伪装为原子事务。 */
export async function runMediaGcPage(deps: MediaGcDependencies, prefix: MediaGcPrefix) {
  assertMediaGcPrefix(prefix)
  const state = await deps.store.read(prefix)
  if (state.prefix !== prefix || !Number.isSafeInteger(state.revision) || state.revision < 0
    || (state.cursor !== null && (typeof state.cursor !== 'string' || !state.cursor.length))) {
    throw new Error('Invalid media GC state')
  }
  const result = await deps.storage.list({ prefix, limit: 90,
    ...(state.cursor === null ? {} : { cursor: state.cursor }) })
  const page = objectListPage(result.keys, result.nextCursor !== null, result.nextCursor ?? undefined)
  // 删除前验证整页，避免前半页已删才发现后半页越界至模板或备份。
  if (page.keys.some(key => !key.startsWith(prefix))
    || (state.cursor !== null && page.nextCursor === state.cursor)) throw new Error('Invalid media GC page')
  let deleted = 0
  for (const key of page.keys) {
    // 清单不授删除资格；逐键使用当前权威状态，不能沿用列举时的业务快照。
    if (await deps.store.isProtected(key)) continue
    await deps.storage.delete(key)
    deleted++
  }
  // 任意读取或删除失败均保留原游标；CAS输家不覆盖并发进度，尾页NULL同样推进revision。
  const advanced = await deps.store.advance({ prefix, revision: state.revision, nextCursor: page.nextCursor })
  return { scanned: page.keys.length, deleted, advanced: advanced !== null }
}
