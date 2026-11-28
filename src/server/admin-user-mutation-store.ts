/** 管理员身份与时间由可信调用边界提供；审计不承担业务幂等。 */
export interface AdminUserMutationCommand {
  adminUserId: string
  targetUserId: string
  now: string
}

/** 用户管理只暴露具体动作，状态、会话及审计由平台原子保存。 */
export interface AdminUserMutationStore {
  setStatus(command: AdminUserMutationCommand & { status: 'active' | 'banned' }): Promise<void>
  setRole(command: AdminUserMutationCommand & { role: 'user' | 'admin' }): Promise<void>
}
