import { Hono } from 'hono'

import { createD1AccountExportStore } from './database/account-export-store'

import { createD1AccountDeletionStore } from './database/d1-account-deletion-store'
import { sessionCookieName } from '../auth'

import { rateLimit } from './workers-http'
import type { AppContext } from '../types'
import { isProduction } from '../util'
import * as shared from '../routes/account'
import type { AccountExportRouteDependencies, AccountDeleteRouteDependencies } from '../routes/account'

function defaultDeleteDependencies(env: Env): AccountDeleteRouteDependencies {
  return {
    store: createD1AccountDeletionStore(env.DB), sessionSecret: env.SESSION_SECRET,
    cookieName: sessionCookieName(env), secureCookie: isProduction(env),
    media: {
      async list(input) {
        const page = await env.MEDIA.list(input)
        return { keys: page.objects.map(object => object.key), cursor: page.truncated ? page.cursor : undefined }
      },
      async deleteMany(keys) { await env.MEDIA.delete([...keys]) },
    },
  }
}

function defaultExportDependencies(env: Env): AccountExportRouteDependencies {
  return { store: createD1AccountExportStore(env.DB), limit: key => rateLimit(env.AUTH_LIMITER, key) }
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createAccountExportRoutes(provided?: AccountExportRouteDependencies) {
  return shared.createAccountExportRoutes<AppContext>(provided ?? (c => defaultExportDependencies(c.env)))
}

/** Workers逐请求装配，显式能力继续调用同一公共工厂。 */
export function createAccountDeleteRoutes(provided?: AccountDeleteRouteDependencies) {
  return shared.createAccountDeleteRoutes<AppContext>(provided ?? (c => defaultDeleteDependencies(c.env)))
}

/** 默认账户组合仍完整挂载导出和注销。 */
export function createAccountRoutes() {
  return new Hono<AppContext>().route('/', createAccountExportRoutes()).route('/', createAccountDeleteRoutes())
}
export const accountRoutes = createAccountRoutes()
