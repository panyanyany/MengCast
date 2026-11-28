import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { MediaCleanupReportClaimCommand } from '../../src/server/media-cleanup-store'
import { prepareMediaCleanup } from '../../src/server/media-cleanup-prepare'
import type { TakedownResolutionDependencies } from '../../src/server/takedown-resolution'
import type { TakedownResolutionEffectsDependencies } from '../../src/server/takedown-resolution-effects'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import type { AppContext } from '../../src/server/types'
import { ApiError, sha256Hex } from '../../src/server/util'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionEffectsFixture, resolutionSnapshot } from './takedown-resolution-effects-fixture'
import { resolutionNow } from './takedown-resolution-fixture'

export { resolutionSnapshot, resolutionNow }
export const takedownHttpOrigin = 'http://localhost'
export interface TakedownResolutionHttpDependencies {
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
}
export type TakedownResolutionRouteFactory = (dependencies: TakedownResolutionHttpDependencies) => Hono<AppContext>
export interface TakedownResolutionRequestOptions {
  reportId?: string
  user?: string
  origin?: string
  rawBody?: string
  method?: string
  path?: string
}

/** 限定宿主固定sid与origin，仅支撑原生HTTP合同，不冒称全app或默认Workers证明。 */
export async function setupAdminTakedownResolutionHttpFixture(
  backend: BusinessBackend,
  factory: TakedownResolutionRouteFactory,
) {
  const base = await setupTakedownResolutionEffectsFixture(backend)
  const { h } = base
  try {
    const sessions = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
    await h.database.execute(`INSERT INTO users(id,email,role,created_at) VALUES
      ('resolution-admin','admin@example.com','admin','2035'),
      ('later-admin','later@example.com','admin','2035'),('member','member@example.com','user','2035')`)
    for (const userId of ['resolution-admin', 'later-admin', 'member']) {
      await sessions.create({ id: await sha256Hex(userId), userId, expiresAt: '2099',
        createdAt: resolutionNow, userAgent: null, ip: null })
    }
    const calls: Record<string, number> = {}
    const events: Array<{ stage: string; args: unknown[] }> = []
    const errors: Array<{ stage: string; error: unknown; stack: string | undefined }> = []
    let caught: unknown
    /** 只包裹真实原生调用记录参数、顺序及原错误，不替代SQL、返回值或资格。 */
    function observe<T extends object>(label: string, target: T): T {
      return new Proxy(target, { get(object, key) {
        const value = Reflect.get(object, key)
        if (typeof value !== 'function') return value
        return async (...args: unknown[]) => {
          const stage = `${label}.${String(key)}`
          calls[stage] = (calls[stage] ?? 0) + 1
          events.push({ stage, args })
          try { return await value.apply(object, args) } catch (error) {
            errors.push({ stage, error, stack: error instanceof Error ? error.stack : undefined })
            throw error
          }
        }
      } })
    }
    const native = base.dependencies
    const resolution: TakedownResolutionDependencies = {
      claims: observe('claims', native.claims), query: observe('query', native.query),
      capture: observe('capture', native.capture), finish: observe('finish', native.finish),
      refund: { identity: observe('identity', native.refund.identity),
        failure: observe('failure', native.refund.failure), history: observe('history', native.refund.history) },
      objects: observe('objects', base.bucket.objects),
    }
    const dependencies: TakedownResolutionHttpDependencies = {
      resolution, effects: { audit: observe('audit', base.deps.audit), notifications: base.deps.notifications },
    }
    const host = new Hono<AppContext>()
    host.onError((error, c) => {
      caught = error
      return c.json({ error: error instanceof ApiError ? error.code : 'internal_error' },
        (error instanceof ApiError ? error.status : 500) as ContentfulStatusCode)
    })
    host.use('*', async (c, next) => {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('origin') !== takedownHttpOrigin) {
        throw new ApiError(403, 'bad_origin')
      }
      // sid只是本限定host的选择；角色/禁用/有效期均读取实际原生会话，不直接塞常量user。
      const token = getCookie(c, 'sid')
      c.set('user', token ? await sessions.load(await sha256Hex(token), resolutionNow) : null)
      await next()
    })
    host.route('/admin', factory(dependencies))
    /** 请求不传任何Env对象；动作工厂只能沿完整显式能力访问业务。 */
    function request(body: unknown = { action: 'remove' }, options: TakedownResolutionRequestOptions = {}) {
      caught = undefined
      const method = options.method ?? 'POST'
      const user = options.user ?? 'resolution-admin'
      const path = options.path ?? `/takedowns/${encodeURIComponent(options.reportId ?? 'resolution')}/resolve`
      return host.request(`${takedownHttpOrigin}/admin${path}`, {
        method,
        headers: { origin: options.origin ?? takedownHttpOrigin, cookie: user ? `sid=${user}` : '',
          'content-type': 'application/json' },
        ...(!['GET', 'HEAD'].includes(method) ? { body: options.rawBody ?? JSON.stringify(body) } : {}),
      })
    }
    /** 真实认领只记录冻结计划，不把支撑调用冒称未来HTTP执行。 */
    function reserve(overrides: Partial<MediaCleanupReportClaimCommand> = {}) {
      return resolution.claims.reserveReport({ ...base.command, ...overrides })
    }
    return {
      ...base, dependencies: resolution, routeDependencies: dependencies, sessions, host, request,
      calls, events, errors, reserve, notificationCalls: base.calls, notificationEvents: base.events,
      notificationErrors: base.errors,
      // 管理员与会话是真实隔离种子；完整十六表期望必须包含它们。
      before: await resolutionSnapshot(h),
      caught: () => caught,
      /** 原生prepare沿实际认领/读取/对象/捕获，返回真实持久状态而非合成prepared行。 */
      async prepare(overrides: Partial<MediaCleanupReportClaimCommand> = {}) {
        const command = { ...base.command, ...overrides }
        const claim = await reserve(overrides)
        if (claim.kind !== 'reserved' && claim.kind !== 'existing') throw new Error('Expected actual native cleanup reservation')
        return prepareMediaCleanup(resolution, claim.operation.id, command.now)
      },
      /** 仅测试持久身份变化；下一请求重新load，不缓存旧管理员角色或状态。 */
      async changeRole(userId: string, role: 'admin' | 'user') {
        await h.database.execute(`UPDATE users SET role=${h.d1 ? '?' : '$1'} WHERE id=${h.d1 ? '?' : '$2'}`, [role, userId])
      },
      async disableUser(userId: string, status: 'banned' | 'deleted') {
        await h.database.execute(`UPDATE users SET status=${h.d1 ? '?' : '$1'} WHERE id=${h.d1 ? '?' : '$2'}`, [status, userId])
      },
      revokeSession: async (userId: string) => sessions.revoke(await sha256Hex(userId)),
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
