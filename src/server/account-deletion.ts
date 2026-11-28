import { AccountDeletionConflictError, type AccountDeletionStore } from './accounts/deletion-store'
import { deletedEmailHash } from './auth'
import { ApiError, nowIso } from './util'

export interface AccountDeletionMedia {
  list(input: { prefix: string; cursor?: string }): Promise<{ keys: string[]; cursor?: string }>
  deleteMany(keys: readonly string[]): Promise<void>
}
export interface AccountDeletionDependencies {
  store: AccountDeletionStore
  media: AccountDeletionMedia
  sessionSecret?: string
}

/** 维持先媒体、后数据库的注销顺序；媒体无法随数据库回滚，任一步失败必须如实上抛。 */
export async function deleteAccount(deps: AccountDeletionDependencies, userId: string): Promise<void> {
  const expected = await deps.store.preflight(userId)
  for (const prefix of [`uploads/${userId}/`, `outputs/${userId}/`]) {
    let cursor: string | undefined
    do {
      const page = await deps.media.list({ prefix, cursor })
      if (page.keys.some(key => !key.startsWith(prefix))) throw new Error('Account media list returned an unrelated object')
      if (page.keys.length) await deps.media.deleteMany(page.keys)
      cursor = page.cursor
    } while (cursor)
  }
  const command = { expected, now: nowIso(), emailHash: await deletedEmailHash({ SESSION_SECRET: deps.sessionSecret }, expected.email) }
  try { await deps.store.commit(command) } catch (error) {
    if (error instanceof AccountDeletionConflictError) {
      // 只诊断当前已失去的资格；身份变化但仍可删时保留冲突，不重放旧计划。
      try { await deps.store.preflight(userId) } catch (current) {
        if (current instanceof ApiError && (current.code === 'account_disabled' || current.code === 'subscription_active')) throw current
      }
    }
    throw error
  }
}
