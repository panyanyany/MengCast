import type { Context } from 'hono'
import { endSession as revokeSession, loadSessionUser as readSession, sessionCookieName,
  startSession as issueSession, upsertUser as signup, type SignupDependencies } from '../auth'
import { adminEmails, type AuthenticationDependencies } from '../auth-dependencies'
import type { SignInProfile } from '../accounts/signup-store'
import type { AppContext } from '../types'
import { getSettings } from './workers-settings'
import { isProduction } from '../util'
import { createD1SessionStore } from './database/d1-session-store'
import { createD1SignupStore } from './database/d1-signup-store'

/** 默认Workers装配按请求读取绑定，已有原生注入能力优先，不读取注册配置。 */
export function getAuthDeps(c: Context<AppContext>): AuthenticationDependencies {
  return c.get('authentication') ?? {
    sessions: createD1SessionStore(c.env.DB), signup: createD1SignupStore(c.env.DB),
    readLoginSettings: () => getSettings(c.env),
    get adminEmails() { return adminEmails(c.env) }, sessionSecret: c.env.SESSION_SECRET,
  }
}

/** 会话加载只依赖会话存储及Cookie策略，不读取注册配置。 */
export function loadSessionUser(c: Context<AppContext>) {
  return readSession(c, { sessions: getAuthDeps(c).sessions, cookieName: sessionCookieName(c.env) })
}

/** 默认Workers签发策略保持可信入口提供的IP与生产Cookie属性。 */
export function startSession(c: Context<AppContext>, userId: string) {
  return issueSession(c, userId, { sessions: getAuthDeps(c).sessions, cookieName: sessionCookieName(c.env),
    secureCookie: isProduction(c.env), clientIp: c.req.header('cf-connecting-ip') ?? null })
}

/** 默认Workers撤销仍在持久化成功后删除Cookie。 */
export function endSession(c: Context<AppContext>) {
  return revokeSession(c, { sessions: getAuthDeps(c).sessions,
    cookieName: sessionCookieName(c.env), secureCookie: isProduction(c.env) })
}

/** 兼容旧Workers注册调用；即使已有用户也先读取配置，读取失败不得写用户。 */
export async function upsertUser(source: Env | SignupDependencies, profile: SignInProfile) {
  const dependencies: SignupDependencies = 'store' in source ? source : {
    store: createD1SignupStore(source.DB), ...await getSettings(source),
    adminEmails: adminEmails(source), sessionSecret: source.SESSION_SECRET,
  }
  return signup(dependencies, profile)
}
