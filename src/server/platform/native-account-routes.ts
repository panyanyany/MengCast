import { Hono } from 'hono'
import type { Pool } from 'pg'
import { adminEmails } from '../auth-dependencies'
import { createDevLoginRoutes, createGoogleOneTapRoutes, createGoogleOAuthRoutes } from '../routes/auth-login'

import { createLogoutRoutes } from '../routes/auth'

import { createAccountRoutes } from '../routes/account'
import { createPostgresSessionStore } from './database/postgres-session-store'
import { createPostgresSignupStore } from './database/postgres-signup-store'
import { createPostgresAccountExportStore } from './database/account-export-store'
import { createPostgresAccountDeletionStore } from './database/postgres-account-deletion-store'
import { createRedisRateLimit } from './redis-rate-limit'
import type { ApiRedis } from './redis-api'
import type { ObjectListCapability } from './storage'
import type { StorageCapability } from './contracts'
import type { RuntimeSettings } from '../settings-schema'
import type { GoogleOAuthConfig } from '../google'
import type { HttpAppContext as AppContext } from '../http-context'
import { readSessionUser } from '../accounts/session-request'
import { ApiError } from '../util'

/** 完整认证/本人数据组装；资源生命周期仍由宿主持有，媒体清理由原领域服务执行。 */
export function createNativeAccountRoutes(resources: { pool: Pool; redis: ApiRedis;
  storage: Pick<StorageCapability, 'delete'> & ObjectListCapability }, services: { loadSettings(): Promise<RuntimeSettings> }, configuration: {
    project: string; siteUrl: string; production: boolean; secureCookie: boolean; cookieName: 'sid' | '__Host-sid'
    sessionSecret: string; adminEmails: string; googleClientId: string | null; googleOAuth: GoogleOAuthConfig | null
    limit: { count: number; seconds: number }
    trustedMetadata(request: Request): { clientIp: string | null; country: string | null }
  }) {
  const sessions = createPostgresSessionStore(resources.pool)
  const authentication = { sessions, signup: createPostgresSignupStore(resources.pool), sessionSecret: configuration.sessionSecret,
    adminEmails: adminEmails({ ADMIN_EMAILS: configuration.adminEmails }), readLoginSettings: services.loadSettings }
  const issuance = { sessions, cookieName: configuration.cookieName, secureCookie: configuration.secureCookie }
  const limiter = createRedisRateLimit(resources.redis, configuration.project, 'auth', configuration.limit.count, configuration.limit.seconds)
  const shared = { authentication, issuance, secureCookie: configuration.secureCookie, limiter, trustedMetadata: configuration.trustedMetadata }
  const auth = new Hono<AppContext>()
  auth.route('/', createGoogleOAuthRoutes<AppContext>({ ...shared, siteUrl: configuration.siteUrl, config: configuration.googleOAuth }))
  auth.route('/', createGoogleOneTapRoutes<AppContext>({ ...shared, clientId: configuration.googleClientId }))
  auth.route('/', createDevLoginRoutes<AppContext>({ authentication, issuance, production: configuration.production, trustedMetadata: configuration.trustedMetadata }))
  auth.route('/', createLogoutRoutes<AppContext>(issuance))
  const account = createAccountRoutes<AppContext>({
    export: { store: createPostgresAccountExportStore(resources.pool),
      limit: async key => { if (!(await limiter.limit(key)).success) throw new ApiError(429, 'rate_limited') } },
    deletion: { store: createPostgresAccountDeletionStore(resources.pool), sessionSecret: configuration.sessionSecret,
      cookieName: configuration.cookieName, secureCookie: configuration.secureCookie,
      media: { async list(input) {
        const page = await resources.storage.list({ ...input, limit: 90 })
        return { keys: page.keys, cursor: page.nextCursor ?? undefined }
      }, async deleteMany(keys) { for (const key of keys) await resources.storage.delete(key) } },
    },
  })
  return { auth, account, sessions,
    readSession: (request: Request) => readSessionUser(request, { sessions, cookieName: configuration.cookieName }) }
}
