import type { Hono } from 'hono'
import type { AppContext } from '../types'
import { getSettings as readSettings } from '../settings'
import { paymentProviderProblems } from '../runtime-config'
import { createSettingsAdminRoutes } from '../settings-admin-routes'
import { createD1SettingsStore } from './database/settings-store'
import { createD1SettingsSaveStore } from './database/d1-settings-save-store'
import { createCloudflareCache } from './cloudflare-cache'

/** Workers默认装配保留权威版本读取和不可变缓存快照策略。 */
export function getSettings(env: Env) {
  return readSettings({ store: createD1SettingsStore(env.DB),
    cache: createCloudflareCache(env.KV, { readCacheTtl: 60 }) })
}

/** 已认证后台请求共用设置保存合同，平台连接只在入口装配。 */
export function registerSettingsAdminRoutes(routes: Hono<AppContext>) {
  routes.route('/', createSettingsAdminRoutes<AppContext>(c => ({
    store: createD1SettingsStore(c.env.DB), save: createD1SettingsSaveStore(c.env.DB),
    paymentProvider: c.env.PAYMENT_PROVIDER,
    providerProblems: provider => paymentProviderProblems(c.env, provider),
  })))
}
