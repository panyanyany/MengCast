import type { UserRow } from '../domain/rows'

/** 只接收令牌哈希；原始令牌由 HTTP 层持有并写入 Cookie。 */
export interface SessionCreateCommand {
  id: string
  userId: string
  expiresAt: string
  createdAt: string
  userAgent: string | null
  ip: string | null
}

/** 具体会话能力负责有效期、账户资格和持久化，业务层不提交 SQL。 */
export interface SessionStore {
  load(tokenHash: string, now: string): Promise<UserRow | null>
  create(command: SessionCreateCommand): Promise<void>
  revoke(tokenHash: string): Promise<void>
}
