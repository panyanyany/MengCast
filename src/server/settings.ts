import type { UserRow } from './domain/rows'
import { LOCALES, type Locale } from '#/config/site'
import type { CacheCapability } from './platform/contracts'
import type { SettingsStore } from './settings-store'
import { ApiError } from './util'
import { mergeSettings, parseStoredSettings, type RuntimeSettings } from './settings-schema'

// 旧入口继续导出原公开符号，业务调用方无需随纯规则提取而迁移。
export { DEFAULT_SETTINGS, SETTING_FIELDS, mergeSettings, parseSettingsPatch } from './settings-schema'
export type { RuntimeSettings, SettingKey, SettingField } from './settings-schema'

// 后台运营参数：只放非敏感、不改代码就要能调的参数；密钥仍放 wrangler secrets，不进数据库。
// 设置与版本在数据库同事务保存；读取先查权威版本，再读该版本缓存，版本键源记录保留60秒。
// 缺失存值或字段已删除时使用 site.ts 默认值；已知字段损坏明确报错。保存为默认值时删行，以后改 site.ts 仍然生效。

export interface SettingsDependencies {
  store: SettingsStore
  cache: CacheCapability
}

/** 先读权威版本；缓存只按不可变快照版本填写，旧回填不能覆盖新版本。 */
export async function getSettings({ store, cache }: SettingsDependencies): Promise<RuntimeSettings> {
  const revision = await store.readRevision()
  const cached = await cache.get(`settings:v2:${revision}`)
  if (cached !== null) {
    let stored: unknown
    try { stored = JSON.parse(cached) } catch {
      // 只捕获本次纯JSON解析，错误不能附带可能包含原文的SyntaxError。
      throw new Error('Invalid stored settings cache: invalid JSON')
    }
    return mergeSettings(stored)
  }
  const snapshot = await store.readSnapshot()
  const stored = parseStoredSettings(snapshot.rawRows)
  const settings = mergeSettings(stored)
  // 版本查询与快照之间可以发生保存；只能使用快照自己的版本键，且不缓存合并后的默认值。
  await cache.put(`settings:v2:${snapshot.revision}`, JSON.stringify(stored), 60)
  return settings
}

// 维护模式下拒绝新的生成和下单；管理员放行，便于维护期间验证
export function assertOpen(settings: RuntimeSettings, user: UserRow) {
  if (settings.maintenance && user.role !== 'admin') throw new ApiError(503, 'maintenance')
}

// 暂停收款时拒绝新的下单；管理员放行
export function assertCheckoutOpen(settings: RuntimeSettings, user: UserRow) {
  assertOpen(settings, user)
  if (settings.checkoutPaused && user.role !== 'admin') throw new ApiError(503, 'checkout_paused')
}

export const referralActive = (settings: RuntimeSettings) => settings.referralRewardCredits > 0

// 全站每日生成上限（UTC 自然日）。预检查只为尽早拒绝；并发提交由 batch 里的断言兜底，超出时整个 batch 回滚
export const utcDayStart = (now: string) => `${now.slice(0, 10)}T00:00:00.000Z`

// 前台公告条与维护提示（/api/me 下发）
export function publicNotice(settings: RuntimeSettings) {
  return {
    maintenance: settings.maintenance,
    checkoutPaused: settings.checkoutPaused,
    announcement: Object.fromEntries(LOCALES.map((locale) => [locale, settings[`announcement.${locale}`]])) as Record<Locale, string>,
  }
}
