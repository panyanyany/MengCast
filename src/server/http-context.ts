import type { UserRow } from './domain/rows'
import type { AuthenticationDependencies } from './auth-dependencies'

/** 共用HTTP身份与能力；具体宿主在自己的上下文追加绑定。 */
export type HttpAppContext = {
  Variables: {
    user: UserRow | null
    authentication?: AuthenticationDependencies
  }
}
