import type { SessionStore } from './accounts/session-store'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { readSessionUser, type SessionRequestDependencies } from './accounts/session-request'
import { adminEmails } from './auth-dependencies'
export { adminEmails } from './auth-dependencies'
import type { SignInProfile, SignupStore } from './accounts/signup-store'
export type { SignInProfile } from './accounts/signup-store'
import type { UserRow } from './domain/rows'
import { createId, isProduction, nowIso, randomToken, sha256Hex } from './util'

const SESSION_DAYS = 30

/** Cookie名称仅由公开环境策略决定，不读取平台绑定。 */
export function sessionCookieName(env: { APP_ENV?: string }) {
  // __Host- 前缀要求 Secure + Path=/ + 无 Domain，只在 HTTPS 生产环境使用
  return isProduction(env) ? '__Host-sid' : 'sid'
}

/** 只加载当前 Cookie 对应的有效会话，依赖故障交由公共错误边界处理。 */
export async function loadSessionUser(c: Context, dependencies: SessionRequestDependencies): Promise<UserRow | null> {
  return readSessionUser(c.req.raw, dependencies)
}

/** 只接受具体创建能力与普通cookie策略，native IP由可信宿主显式提供。 */
export interface SessionIssuanceDependencies {
  sessions: Pick<SessionStore, 'create'>
  cookieName: 'sid' | '__Host-sid'
  secureCookie: boolean
  clientIp: string | null
}

/** 先完成原生持久化，再签发保持现有安全属性的登录 Cookie。 */
export async function startSession(c: Context, userId: string, deps: SessionIssuanceDependencies) {
  // JS调用不能靠静态类型保证策略；必须在创建session前拒绝非法配置。
  if ((deps.cookieName !== 'sid' && deps.cookieName !== '__Host-sid')
    || (deps.cookieName === '__Host-sid' && deps.secureCookie !== true)) throw new Error('Invalid session cookie policy')
  const token = randomToken()
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000)
  // 原生存储完成 active 资格与写入后才签发 Cookie，失败不得留下浏览器登录凭据。
  await deps.sessions.create({
    id: await sha256Hex(token), userId, expiresAt: expires.toISOString(), createdAt: nowIso(),
    userAgent: c.req.header('user-agent')?.slice(0, 300) ?? null, ip: deps.clientIp,
  })
  setCookie(c, deps.cookieName, token, {
    httpOnly: true, secure: deps.secureCookie, sameSite: 'Lax', path: '/', expires,
  })
}

/** 撤销与Cookie策略是具体能力；原生宿主无需任何Env绑定。 */
export interface SessionRevocationDependencies {
  sessions: Pick<SessionStore, 'revoke'>
  cookieName: string
  secureCookie: boolean
}

/** 服务端撤销成功后再清 Cookie，失败不得伪装成退出成功。 */
export async function endSession(c: Context, deps: SessionRevocationDependencies) {
  const token = getCookie(c, deps.cookieName)
  if (token) await deps.sessions.revoke(await sha256Hex(token))
  deleteCookie(c, deps.cookieName, { path: '/', secure: deps.secureCookie })
}

/** 使用配置中的管理员邮箱名单判定身份。 */
export function isAdminEmail(env: { ADMIN_EMAILS: string }, email: string) {
  return adminEmails(env).includes(email.toLowerCase())
}

// 注销账号只留邮箱的加盐哈希（deleted_accounts），用来识别“注销后用同一邮箱重新注册”。
// 盐是 SESSION_SECRET：换密钥后旧记录对不上，这些邮箱会再领一次注册赠送
export async function deletedEmailHash(env: { SESSION_SECRET?: string }, email: string) {
  return sha256Hex(`deleted-email:${env.SESSION_SECRET ?? ''}:${email.trim().toLowerCase()}`)
}

export interface SignupDependencies {
  store: SignupStore
  signupBonusCredits: number
  signupBonusValidDays: number
  adminEmails: readonly string[]
  sessionSecret?: string
}

/** 登录统一构造注册命令；身份、赠送和邀请的并发判定全部交由原生事务能力。 */
export async function upsertUser(dependencies: SignupDependencies, profile: SignInProfile): Promise<UserRow> {
  const email = profile.email.trim().toLowerCase()
  return dependencies.store.signup({
    profile, id: createId('usr'), now: nowIso(),
    admin: dependencies.adminEmails.some(value => value.trim().toLowerCase() === email),
    signupBonusCredits: dependencies.signupBonusCredits,
    signupBonusValidDays: dependencies.signupBonusValidDays,
    deletedEmailHash: await deletedEmailHash({ SESSION_SECRET: dependencies.sessionSecret }, email),
  })
}

/** 输出浏览器需要的身份字段，不暴露内部账号状态。 */
export function publicUser(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatar_url,
    role: user.role,
    credits: user.credits,
    createdAt: user.created_at,
  }
}
