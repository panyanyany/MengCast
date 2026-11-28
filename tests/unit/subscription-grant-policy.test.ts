import { describe, expect, it } from 'vitest'
import { planSubscriptionGrant } from '#/server/subscription-grant-policy'
import type { SubscriptionRow } from '#/server/types'

const start = '2026-01-31T00:00:00.000Z'
const feb = '2026-02-28T00:00:00.000Z'
const march = '2026-03-31T00:00:00.000Z'
const sub: SubscriptionRow = {
  id: 'sub', user_id: 'buyer', provider: 'stripe', provider_subscription_id: 'remote', provider_customer_id: null,
  plan_id: 'yearly', interval: 'year', credits_per_month: 17, amount_cents: 1234, currency: 'USD', status: 'active',
  cancel_at_period_end: 1, current_period_start: start, current_period_end: '2027-01-31T03:00:00.000Z',
  current_order_id: 'order', grants_done: 1, next_grant_at: feb, state_at: start,
  created_at: start, updated_at: start, ended_at: null,
}
// 固定输入时间；只验证业务计划，不依赖系统时钟或数据库。
const plan = (patch: Partial<SubscriptionRow> = {}, now = feb, status: string | null = 'paid') =>
  planSubscriptionGrant({ ...sub, ...patch }, status, now)

describe('月度补发单游标政策', () => {
  it('月末按原周期锚点推进，发放额和幂等键稳定，输入不变', () => {
    const before = structuredClone(sub)
    const expected = { kind: 'grantValid', grantsDone: 2, nextGrantAt: march, ledger: {
      userId: 'buyer', delta: 17, reason: 'subscription', refId: 'order',
      idempotencyKey: 'subscription_grant:order:1', note: 'yearly month 2', expiresAt: march,
    } }
    expect(plan()).toEqual(expected)
    expect(plan()).toEqual(expected)
    expect(sub).toEqual(before)
  })

  it('到期边界只跳过一个月，没有补发流水，下一月仍从原锚点推算', () => {
    expect(plan({}, march)).toEqual({ kind: 'skipExpired', grantsDone: 2, nextGrantAt: march })
    expect(plan({ grants_done: 2, next_grant_at: march }, march)).toMatchObject({
      kind: 'grantValid', grantsDone: 3, nextGrantAt: '2026-04-30T00:00:00.000Z',
      ledger: { idempotencyKey: 'subscription_grant:order:2', expiresAt: '2026-04-30T00:00:00.000Z' },
    })
  })

  it('最后一个有效月份跨年结束且不为多出的三小时再排补发', () => {
    expect(plan({ grants_done: 11, next_grant_at: '2026-12-31T00:00:00.000Z' }, '2026-12-31T00:00:00.000Z'))
      .toMatchObject({ kind: 'grantValid', grantsDone: 12, nextGrantAt: null, ledger: { expiresAt: '2027-01-31T00:00:00.000Z' } })
  })

  it('周期完全结束也只推进一个过期月份', () => {
    expect(plan({ grants_done: 11, next_grant_at: '2026-12-31T00:00:00.000Z' }, '2027-02-01T00:00:00.000Z'))
      .toEqual({ kind: 'skipExpired', grantsDone: 12, nextGrantAt: null })
  })

  it.each(['past_due', 'canceled', 'expired'] as const)('非 active 状态 %s 停止补发', (status) => {
    expect(plan({ status })).toEqual({ kind: 'stop', nextGrantAt: null })
  })

  it.each(['pending', 'refunded', null])('订单状态 %s 不具备发放资格', (status) => {
    expect(plan({}, feb, status)).toEqual({ kind: 'stop', nextGrantAt: null })
  })

  it.each(['current_order_id', 'current_period_start', 'current_period_end'] as const)('缺少 %s 时停止补发', (key) => {
    expect(plan({ [key]: null })).toEqual({ kind: 'stop', nextGrantAt: null })
  })

  it.each([null, march])('新上下文游标 %s 尚未到期，不能清掉或推进', (next_grant_at) => {
    expect(plan({ next_grant_at, status: 'canceled' })).toEqual({ kind: 'notDue' })
  })

  it('月付沿用支付商当期终点并结束游标', () => {
    expect(plan({ interval: 'month', current_period_end: march, grants_done: 0, next_grant_at: start }, start))
      .toMatchObject({ kind: 'grantValid', grantsDone: 1, nextGrantAt: null, ledger: { expiresAt: march } })
  })
})
