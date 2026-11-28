import type { UserRow } from '../domain/rows'

export type AccountDeletionIdentity = Pick<UserRow, 'id' | 'email' | 'google_sub' | 'status'>
export interface AccountDeletionCommand {
  expected: AccountDeletionIdentity
  emailHash: string
  now: string
}

/** 清理媒体后的最终资格发生变化，调用方必须停止注销而非重放旧计划。 */
export class AccountDeletionConflictError extends Error {
  constructor() { super('Account deletion identity or subscription changed'); this.name = 'AccountDeletionConflictError' }
}

export interface AccountDeletionStore {
  /** 媒体清理前核对身份及全部自动续费订阅。 */
  preflight(userId: string): Promise<AccountDeletionIdentity>
  /** 媒体清理后重新核对资格，并将数据库清理、回收和会话撤销共同提交。 */
  commit(command: AccountDeletionCommand): Promise<void>
}
