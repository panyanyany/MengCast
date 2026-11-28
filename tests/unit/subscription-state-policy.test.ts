import { describe, expect, it } from 'vitest'
import { planSubscriptionState } from '#/server/order-subscription-state-policy'
import type { SubscriptionEvent } from '#/server/payments/types'
import type { SubscriptionRow } from '#/server/types'

const start = '2030-01-01T00:00:00.000Z'
const now = '2030-01-05T00:00:00.000Z'
const end = '2031-01-01T00:00:00.000Z'
const sub: SubscriptionRow = {
  id: 'sub', user_id: 'buyer', provider: 'stripe', provider_subscription_id: 'remote', provider_customer_id: 'customer',
  plan_id: 'yearly', interval: 'year', credits_per_month: 17, amount_cents: 1234, currency: 'USD', status: 'active',
  cancel_at_period_end: 1, current_period_start: start, current_period_end: end, current_order_id: 'order',
  grants_done: 1, next_grant_at: '2030-02-01T00:00:00.000Z', state_at: '2030-01-03T00:00:00.000Z',
  created_at: start, updated_at: start, ended_at: null,
}
// 最小状态事件不携带取消、套餐或周期变更。
function event(patch: Partial<SubscriptionEvent> = {}): SubscriptionEvent {
  return { kind: 'subscription', orderId: null, eventId: 'evt', eventType: 'subscription.updated',
    providerSubscriptionId: 'remote', providerCustomerId: null, productId: null, site: null,
    status: null, cancelAtPeriodEnd: null, periodStart: null, periodEnd: null, occurredAt: now, ...patch }
}
const plan = (patch: Partial<SubscriptionEvent> = {}, input = sub) => planSubscriptionState(input, event(patch), now, { monthly: 'product-month' })

describe('订阅状态纯计划保持既有政策', () => {
  it('不修改输入，未给字段保留，并把有效事件时间标准化', () => {
    const before = structuredClone(sub)
    const { command, result } = plan({ occurredAt: '2030-01-05T08:00:00+08:00' })
    expect(result).toEqual({ status: 'processed', orderId: 'order' })
    expect(command.expected).toEqual(before)
    expect(command.expected).not.toBe(sub)
    expect(command.update).toMatchObject({ status: 'active', cancel_at_period_end: 1, provider_customer_id: 'customer',
      current_period_start: start, current_period_end: end, next_grant_at: '2030-02-01T00:00:00.000Z',
      plan_id: 'yearly', credits_per_month: 17, amount_cents: 1234, state_at: now, updated_at: now, ended_at: null })
    expect(command.alignment).toBeUndefined()
    expect(sub).toEqual(before)
  })

  it('早于水位的事件保留快照但没有更新或批次对齐', () => {
    expect(plan({ occurredAt: start, status: 'expired', periodEnd: '2032-01-01T00:00:00.000Z' })).toEqual({
      result: { status: 'ignored', orderId: 'order', note: 'stale subscription event' }, command: { expected: sub, update: null },
    })
  })

  it.each([null, 'invalid'])('无有效时间 %s 不推进水位，仍采用传入处理时间', (occurredAt) => {
    expect(plan({ occurredAt, cancelAtPeriodEnd: false }).command.update)
      .toMatchObject({ state_at: null, updated_at: now, cancel_at_period_end: 0 })
  })

  it('商品映射换套餐，显式套餐优先；相同或未知套餐保留历史价格', () => {
    expect(plan({ productId: 'product-month' }).command.update)
      .toMatchObject({ plan_id: 'monthly', interval: 'month', credits_per_month: 60, amount_cents: 1490, currency: 'USD' })
    for (const planId of ['yearly', 'missing']) {
      expect(plan({ planId, productId: 'product-month' }).command.update)
        .toMatchObject({ plan_id: 'yearly', interval: 'year', credits_per_month: 17, amount_cents: 1234 })
    }
  })

  it('年付同一期校正重算补发和当前批次到期，跨期先停发', () => {
    const correctedStart = '2030-01-02T00:00:00.000Z'
    const correctedEnd = '2031-01-02T00:00:00.000Z'
    const command = plan({ periodStart: correctedStart, periodEnd: correctedEnd }).command
    expect(command.update?.next_grant_at).toBe('2030-02-02T00:00:00.000Z')
    expect(command.alignment).toEqual({ subscriptionId: 'sub', orderId: 'order', periodStart: correctedStart,
      periodEnd: correctedEnd, expiresAt: '2030-02-02T00:00:00.000Z' })
    const nextCycle = plan({ periodStart: end, periodEnd: '2032-01-01T00:00:00.000Z' }).command
    expect(nextCycle.update?.next_grant_at).toBeNull()
    expect(nextCycle.alignment).toBeUndefined()
  })

  it('两天恰为跨期边界；没有已发批次时不生成对齐命令', () => {
    const boundary = plan({ periodStart: '2030-01-03T00:00:00.000Z' }).command
    expect(boundary.update?.next_grant_at).toBeNull()
    expect(boundary.alignment).toBeUndefined()
    expect(plan({ periodEnd: '2031-01-02T00:00:00.000Z' }, { ...sub, grants_done: 0 }).command.alignment).toBeUndefined()
  })

  it.each(['canceled', 'expired'] as const)('终止 %s 停发，结束时间由输入决定，恢复时清除', (status) => {
    expect(plan({ status }).command.update).toMatchObject({ next_grant_at: null, ended_at: now })
    expect(plan({ status }, { ...sub, ended_at: start }).command.update?.ended_at).toBe(start)
    expect(plan({ status: 'active' }, { ...sub, status, ended_at: start }).command.update?.ended_at).toBeNull()
    expect(plan({ status, periodEnd: '2032-01-01T00:00:00.000Z' }).command.alignment).toBeUndefined()
  })
})
