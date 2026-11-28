import type { Context } from 'hono'
import { createDevLoginRoutes as sharedDev, createGoogleOneTapRoutes as sharedOneTap, createGoogleOAuthRoutes as sharedOAuth,
  type DevLoginDependencies, type GoogleOneTapDependencies, type GoogleOAuthDependencies } from '../routes/auth-login'
import type { AppContext } from '../types'
import type { AuthenticationDependencies } from '../auth-dependencies'
import { getAuthDeps } from './workers-auth'
import { sessionCookieName } from '../auth'
import { googleClientId, googleOAuthConfig } from '../google'
import { publicOrigin } from '#/shared/urls'
import { isProduction } from '../util'
import { createCloudflareRateLimit } from './rate-limit'

/** Getter保留原求值顺序：生产门禁、nonce和坏OAuth状态都不得提前读取身份库或限流配置。 */
function dependencies(c: Context<AppContext>): DevLoginDependencies & GoogleOneTapDependencies & GoogleOAuthDependencies {
  let authentication: AuthenticationDependencies | undefined
  return {
    get authentication() { return authentication ??= getAuthDeps(c) },
    get production() { return isProduction(c.env) },
    trustedMetadata: request => ({ clientIp: request.headers.get('cf-connecting-ip'), country: request.headers.get('cf-ipcountry') }),
    get issuance(): DevLoginDependencies['issuance'] { return { sessions: this.authentication.sessions, cookieName: sessionCookieName(c.env), secureCookie: isProduction(c.env) } },
    get clientId() { return googleClientId(c.env) ?? null },
    get secureCookie() { return isProduction(c.env) },
    get limiter() { return createCloudflareRateLimit(c.env.AUTH_LIMITER) },
    get config() { return googleOAuthConfig(c.env, publicOrigin(c.env.API_URL?.trim() || c.env.SITE_URL)) },
    get siteUrl() { return c.env.SITE_URL },
  }
}

/** Workers默认开发登录与显式能力共用真实注册和签发路径。 */
export function createDevLoginRoutes(provided?: DevLoginDependencies) { return sharedDev<AppContext>(provided ?? dependencies) }
/** Workers默认OneTap保留原nonce、限流及校验顺序。 */
export function createGoogleOneTapRoutes(provided?: GoogleOneTapDependencies) { return sharedOneTap<AppContext>(provided ?? dependencies) }
/** Workers默认OAuth保留固定网站和API地址政策。 */
export function createGoogleOAuthRoutes(provided?: GoogleOAuthDependencies) { return sharedOAuth<AppContext>(provided ?? dependencies) }
