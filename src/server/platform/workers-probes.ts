import type { Hono } from 'hono'
import { createProviderProbes, registerProbeAdminRoutes, type ProbeDependencies } from '../probes'
import type { AppContext } from '../types'
import { createD1AdminAuditStore } from './database/admin-audit-store'
import { workersEmailConfig as emailConfig } from './workers-email'
import { getWorkersPaymentProvider as getPaymentProvider } from './workers-payment-providers'
import { getSettings } from './workers-settings'

/** 只有Workers边界读取绑定；共用探测只接收完整能力，不识别平台或尝试回退。 */
export function createWorkersProbeDependencies(env: Env): ProbeDependencies {
  const concrete = createProviderProbes(env, override => getPaymentProvider(env, override))
  return {
    storage: { put: async (key, body) => { await env.MEDIA.put(key, body) },
      head: key => env.MEDIA.head(key), delete: key => env.MEDIA.delete(key) },
    cache: { get: key => env.KV.get(key), put: (key, value, ttl) => env.KV.put(key, value, { expirationTtl: ttl }),
      delete: key => env.KV.delete(key) },
    email: () => emailConfig(env), paymentOverride: async () => (await getSettings(env)).paymentProvider,
    providers: concrete.providers,
    labels: { storage: 'R2', kv: 'KV', email: 'Email', ...concrete.labels },
    // 仅用于对字符串密钥脱敏；运行器不会序列化完整平台环境。
    secrets: env as unknown as Readonly<Record<string, unknown>>,
  }
}

/** Workers按请求持有绑定，权限/目标校验与审计仍只由共用HTTP注册函数执行。 */
export function registerWorkersProbeAdminRoutes(routes: Hono<AppContext>) {
  registerProbeAdminRoutes(routes, context => ({ probe: createWorkersProbeDependencies(context.env),
    audit: createD1AdminAuditStore(context.env.DB) }))
}
