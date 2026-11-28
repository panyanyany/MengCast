import { Hono, type Context } from 'hono'
import { readJson, requireAdmin } from './http'
import { DEFAULT_SETTINGS, SETTING_FIELDS, mergeSettings, parseSettingsPatch, parseStoredSettings } from './settings-schema'
import type { SettingsSaveStore, SettingsStore } from './settings-store'
import type { HttpAppContext } from './http-context'
import { ApiError, nowIso } from './util'

export interface SettingsAdminDependencies {
  store: SettingsStore
  save: SettingsSaveStore
  paymentProvider: string
  providerProblems(provider: string): string[]
}

/** 后台每次读数据库原值；支付商默认标签只反映当前部署配置。 */
async function adminView(deps: SettingsAdminDependencies) {
  const [rows, overrides] = await Promise.all([deps.store.loadRows(), deps.store.listOverrides()])
  const fields = SETTING_FIELDS.map(field => field.kind === 'select' && field.key === 'paymentProvider'
    ? { ...field, options: field.options.map(option => option.value ? option
      : { ...option, label: `跟随部署配置（PAYMENT_PROVIDER=${deps.paymentProvider || '未配置'}）` }) } : field)
  return { fields, values: mergeSettings(parseStoredSettings(rows)), defaults: DEFAULT_SETTINGS, overrides }
}

/** 具体依赖供原生运行时注入；请求resolver只供默认Workers延后装配。 */
export function createSettingsAdminRoutes<E extends HttpAppContext = HttpAppContext>(source: SettingsAdminDependencies | ((c: Context<E>) => SettingsAdminDependencies)) {
  const routes = new Hono<E>()
  const dependencies = (c: Context<E>) => typeof source === 'function' ? source(c) : source
  routes.get('/settings', async c => {
    requireAdmin(c)
    return c.json(await adminView(dependencies(c)))
  })
  routes.post('/settings', async c => {
    const admin = requireAdmin(c)
    const deps = dependencies(c)
    const patch = parseSettingsPatch((await readJson<{ values: unknown }>(c)).values)
    // 配置拒绝先于数据库写入；只检查将要启用的支付商。
    if (patch.paymentProvider) {
      const problems = deps.providerProblems(patch.paymentProvider)
      if (problems.length) throw new ApiError(400, 'invalid_setting', `收款渠道切换到 ${patch.paymentProvider} 前需要先配好：${problems.join('；')}`)
    }
    await deps.save.save({ adminId: admin.id, patch, now: nowIso() })
    return c.json(await adminView(deps))
  })
  return routes
}
