import type { SessionStore } from './accounts/session-store'
import type { SignupStore } from './accounts/signup-store'

/** 登录仅消费三个业务配置值，不依赖设置存储或宿主绑定。 */
export interface LoginSettings {
  signupBonusCredits: number
  signupBonusValidDays: number
  referralRewardCredits: number
}

/** 宿主提供原生能力；注册配置按每次登录读取，不固定为启动时快照。 */
export interface AuthenticationDependencies {
  sessions: SessionStore
  signup: SignupStore
  readLoginSettings(): Promise<LoginSettings>
  adminEmails: readonly string[]
  sessionSecret?: string
}

/** 管理员邮箱比较统一去空白并转小写。 */
export function adminEmails(configuration: { ADMIN_EMAILS: string }) {
  return configuration.ADMIN_EMAILS.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
}
