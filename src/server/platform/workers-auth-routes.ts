import { Hono } from 'hono'
import type { AppContext } from '../types'
import { sessionCookieName, type SessionRevocationDependencies } from '../auth'
import { createLogoutRoutes as sharedLogout } from '../routes/auth'
import { getAuthDeps } from './workers-auth'
import { isProduction } from '../util'
import { createDevLoginRoutes, createGoogleOneTapRoutes, createGoogleOAuthRoutes } from './workers-auth-login-routes'

/** 默认注销逐请求选择会话和Cookie政策；提供能力时不读取绑定。 */
export function createLogoutRoutes(provided?: SessionRevocationDependencies) {
  return sharedLogout<AppContext>(provided ?? (c => ({ sessions: getAuthDeps(c).sessions,
    cookieName: sessionCookieName(c.env), secureCookie: isProduction(c.env) })))
}
export const authRoutes = new Hono<AppContext>()
  .route('/', createGoogleOAuthRoutes()).route('/', createGoogleOneTapRoutes())
  .route('/', createDevLoginRoutes()).route('/', createLogoutRoutes())
