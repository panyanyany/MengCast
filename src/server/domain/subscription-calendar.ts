import type { SubscriptionPlan } from '#/config/site'
import type { SubscriptionRow } from './rows'

// 共用日历规则不连接数据库；月末截断和年付有效窗口保持既有业务定义。
const DAY_MS = 86400_000

/** 按UTC日历月推进，目标月份不足原日期时截断到月末。 */
export function addMonths(iso: string, months: number) {
  const d = new Date(iso)
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()),
  )
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay))
  return target.toISOString()
}

/** 收费周期只换算月数，沿用同一日历推进规则。 */
export function addInterval(iso: string, interval: SubscriptionPlan['interval']) {
  return addMonths(iso, interval === 'year' ? 12 : 1)
}

// 第 k 个月（从 0 起）的积分：从当期开始日加 k 个月起算，到下个月同日或当期结束时作废。
// 月付只有 k = 0，直接用当期结束时间，不受支付商周期和日历月的几小时差影响
export function grantWindow(sub: Pick<SubscriptionRow, 'interval' | 'current_period_start' | 'current_period_end'>, k: number) {
  const start = addMonths(sub.current_period_start!, k)
  const periodEnd = sub.current_period_end!
  if (sub.interval === 'month') return { start, expiresAt: periodEnd }
  const monthEnd = addMonths(sub.current_period_start!, k + 1)
  return { start, expiresAt: monthEnd < periodEnd ? monthEnd : periodEnd }
}

// 年付的下一次补发时间；离当期结束不到一天时不再补发（支付商的周期可能比 12 个日历月长几个小时）
export function nextGrantAt(sub: Pick<SubscriptionRow, 'interval' | 'current_period_start' | 'current_period_end'>, grantsDone: number) {
  if (sub.interval !== 'year') return null
  const next = addMonths(sub.current_period_start!, grantsDone)
  return Date.parse(next) < Date.parse(sub.current_period_end!) - DAY_MS ? next : null
}

