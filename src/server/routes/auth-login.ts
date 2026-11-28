import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { bodyLimit } from 'hono/body-limit'
import { attributionSignal, OAUTH_ATTRIBUTION_COOKIE } from '#/shared/attribution-contract'
import { publicOrigin } from '#/shared/urls'
import { Hono, type Context, type Handler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { exchangeGoogleCode, googleAuthRedirect, verifyGoogleIdToken, type GoogleOAuthConfig } from '../google'
import type { RateLimitCapability } from '../platform/contracts'
import type { SignInProfile } from '../accounts/signup-store'
import type { AuthenticationDependencies } from '../auth-dependencies'

import { publicUser, startSession, upsertUser, type SessionIssuanceDependencies } from '../auth'
import { requestAttribution } from '../attribution'
import { isLocalDevAccess, readJson } from '../http'

import { requestReferral } from '../referrals'

import { safeRedirectPath } from '#/lib/redirect'
import { ApiError, constantTimeEqual, randomToken } from '../util'

interface LoginDependencies {
  authentication: AuthenticationDependencies
  metadata: { clientIp: string | null; country: string | null }
  attribution?: string
}
export interface DevLoginDependencies extends Omit<LoginDependencies, 'metadata'> {
  production: boolean
  trustedMetadata(request: Request): { clientIp: string | null; country: string | null }
  issuance: Omit<SessionIssuanceDependencies, 'clientIp'>
}

/** 注册配置每次读取一次；真实注册store同时负责资格、赠送与邀请原子提交。 */
export async function loginUser<E extends HttpAppContext>(c: Context<E>, profile: SignInProfile, deps: LoginDependencies) {
  const { authentication: auth, metadata } = deps
  const settings = await auth.readLoginSettings()
  return upsertUser({ ...settings, store: auth.signup, adminEmails: auth.adminEmails, sessionSecret: auth.sessionSecret }, {
    ...profile, attribution: requestAttribution(c, 'first', { country: metadata.country }, deps.attribution),
    referral: await requestReferral(c, { active: settings.referralRewardCredits > 0,
      sessionSecret: auth.sessionSecret, clientIp: metadata.clientIp }),
  })
}

/** 宿主显式提供可信能力；生产和本机门禁先于JSON、配置与身份读取。 */
export function createDevLoginRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<DevLoginDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/dev-login', async c => {
    const deps = resolveHttpDependencies(provided, c)
    const production = deps.production
    if (production) throw new ApiError(404, 'not_found')
    // 本次可信元数据只解析一次，门禁、归因、邀请与会话使用同一个局部值。
    const metadata = deps.trustedMetadata(c.req.raw)
    const clientIp = metadata.clientIp
    // 必须在读取JSON、设置和数据库之前拒绝生产或代理入口。
    if (!isLocalDevAccess(c.req, { production, clientIp })) throw new ApiError(404, 'not_found')
    const { email, name } = await readJson<{ email: string; name: string }>(c)
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, 'invalid_email')
    const authentication = deps.authentication
    const user = await loginUser(c, { email, name: name ?? email.split('@')[0] ?? null,
      picture: null, googleSub: null, country: null, locale: null }, { authentication, metadata })
    const issuance: Omit<SessionIssuanceDependencies, 'clientIp'> = deps.issuance
    await startSession(c, user.id, { ...issuance, clientIp })
    return c.json({ user: publicUser(user) })
  })
  return routes
}

export interface GoogleOneTapDependencies {
  authentication: AuthenticationDependencies
  clientId: string | null
  secureCookie: boolean
  issuance: Omit<SessionIssuanceDependencies, 'clientIp'>
  limiter: RateLimitCapability
  // 宿主逐请求从可信连接上下文读取；禁止跨请求修改共享metadata对象。
  trustedMetadata(request: Request): { clientIp: string | null; country: string | null }
}

/** nonce与One Tap保留原验证器、cookie时序和真实注册签发，显式分支无Env。 */
export function createGoogleOneTapRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<GoogleOneTapDependencies, E>) {
  const routes = new Hono<E>()
  routes.get('/google/nonce', c => {
    const deps = resolveHttpDependencies(provided, c)
    if (!(deps.clientId)) throw new ApiError(503, 'google_not_configured')
    const nonce = randomToken(18)
    setCookie(c, 'g_nonce', nonce, { httpOnly: true, secure: deps.secureCookie,
      sameSite: 'Strict', path: '/api/auth/google', maxAge: 600 })
    c.header('Cache-Control', 'no-store')
    return c.json({ nonce })
  })
  routes.post('/google/one-tap', async c => {
    const deps = resolveHttpDependencies(provided, c)
    const metadata = deps.trustedMetadata(c.req.raw)
    {
      if (!(await deps.limiter.limit(metadata.clientIp ?? 'local')).success) throw new ApiError(429, 'rate_limited')
    }
    const clientId = deps.clientId
    if (!clientId) throw new ApiError(503, 'google_not_configured')
    const { credential } = await readJson<{ credential: string }>(c)
    if (!credential) throw new ApiError(400, 'missing_credential')
    const nonce = getCookie(c, 'g_nonce') ?? ''
    const secureCookie = deps.secureCookie
    deleteCookie(c, 'g_nonce', { path: '/api/auth/google', secure: secureCookie })
    const profile = await verifyGoogleIdToken(credential, clientId, nonce)
    const authentication = deps.authentication
    const user = await loginUser(c, { email: profile.email, name: profile.name, picture: profile.picture,
      googleSub: profile.sub, country: metadata.country, locale: null }, { authentication, metadata })
    const issuance: Omit<SessionIssuanceDependencies, 'clientIp'> = deps.issuance
    await startSession(c, user.id, { ...issuance, clientIp: metadata.clientIp })
    return c.json({ user: publicUser(user) })
  })
  return routes
}

export interface GoogleOAuthDependencies extends Omit<GoogleOneTapDependencies, 'clientId'> {
  config: GoogleOAuthConfig | null
  siteUrl: string
}

/** OAuth保留PKCE/nonce；回调只用配置API，成功和错误均回固定网站。 */
export function createGoogleOAuthRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<GoogleOAuthDependencies, E>) {
  const routes = new Hono<E>()
  // 网站与API分离时不能把浏览器留在后端，也不能信任请求Host。
  const website = (c: Context<E>, path: string) => new URL(path,
    publicOrigin(resolveHttpDependencies(provided, c).siteUrl)).href
  const start: Handler<E> = async c => {
    const deps = resolveHttpDependencies(provided, c)
    {
      const metadata = deps.trustedMetadata(c.req.raw)
      if (!(await deps.limiter.limit(metadata.clientIp ?? 'local')).success) throw new ApiError(429, 'rate_limited')
    }
    const config = deps.config
    if (!config) throw new ApiError(503, 'google_not_configured')
    const { url, state, verifier, nonce } = await googleAuthRedirect(config)
    // 回跳路径最后保存，保留包含竖线的合法查询参数。
    setCookie(c, 'oauth_state', `${state}|${verifier}|${nonce}|${safeRedirectPath(c.req.query('redirect'), '/dashboard')}`, {
      httpOnly: true, secure: deps.secureCookie,
      sameSite: 'Lax', path: '/api/auth/google', maxAge: 600,
    })
    // 表单传营销上下文，不进入URL；GET旧协议清掉先前流程上下文，防止串用。
    if (c.req.method === 'POST') {
      const type = c.req.header('content-type')?.split(';')[0]?.trim()
      if (type !== 'application/x-www-form-urlencoded') throw new ApiError(400, 'invalid_request')
      const form = await c.req.parseBody()
      setCookie(c, OAUTH_ATTRIBUTION_COOKIE, attributionSignal(form.attribution), {
        httpOnly: true, secure: deps.secureCookie,
        sameSite: 'Lax', path: '/api/auth/google', maxAge: 600,
      })
    } else deleteCookie(c, OAUTH_ATTRIBUTION_COOKIE, { path: '/api/auth/google' })
    return c.redirect(url)
  }
  routes.get('/google/start', start)
  routes.post('/google/start', bodyLimit({ maxSize: 8192, onError: () => { throw new ApiError(413, 'invalid_request') } }), start)
  routes.get('/google/callback', async c => {
    const deps = resolveHttpDependencies(provided, c)
    const attribution = getCookie(c, OAUTH_ATTRIBUTION_COOKIE)
    deleteCookie(c, OAUTH_ATTRIBUTION_COOKIE, { path: '/api/auth/google' })
    const [expectedState, verifier, nonce, ...rest] = (getCookie(c, 'oauth_state') ?? '').split('|')
    const redirectTo = rest.join('|')
    deleteCookie(c, 'oauth_state', { path: '/api/auth/google' })
    const state = c.req.query('state') ?? '', code = c.req.query('code')
    if (!expectedState || !verifier || !nonce || !code || !constantTimeEqual(state, expectedState)) {
      return c.redirect(website(c, '/sign-in?error=oauth_state'))
    }
    const config = deps.config
    if (!config) throw new ApiError(503, 'google_not_configured')
    try {
      const profile = await exchangeGoogleCode(code, config, { verifier, nonce })
      const metadata = deps.trustedMetadata(c.req.raw)
      const authentication = deps.authentication
      const user = await loginUser(c, { email: profile.email, name: profile.name, picture: profile.picture,
        googleSub: profile.sub, country: metadata.country, locale: null }, { authentication, metadata, attribution })
      const issuance: Omit<SessionIssuanceDependencies, 'clientIp'> = deps.issuance
      await startSession(c, user.id, { ...issuance, clientIp: metadata.clientIp })
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'oauth_failed'
      if (!(error instanceof ApiError)) console.error(error)
      return c.redirect(website(c, `/sign-in?error=${code}`))
    }
    return c.redirect(website(c, safeRedirectPath(redirectTo, '/dashboard')))
  })
  return routes
}
