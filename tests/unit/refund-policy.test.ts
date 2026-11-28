import { describe, expect, it } from 'vitest'
import { planRefund } from '#/server/order-refund-policy'
import { planRefund as legacyPlanRefund } from '#/server/orders'

const paidOrder = {
  status: 'paid' as const, credits: 60, amount_cents: 1990,
  paid_amount_cents: 2189, refunded_amount_cents: 0, refunded_credits: 0,
}

// 纯政策搬迁保留旧导出，并覆盖原有退款规则的边界，不改变金额验证职责。
describe('公共退款政策兼容性', () => {
  it('旧入口继续导出同一政策函数', () => {
    expect(legacyPlanRefund).toBe(planRefund)
  })

  it('原始实收优先于订单实收，缺失或零值沿用旧回退规则', () => {
    expect(planRefund(paidOrder, { amountCents: 995, originalAmountCents: 1990 })).toEqual({ full: false, paidCents: 1990, credits: 30, amountCents: 995 })
    expect(planRefund(paidOrder, { amountCents: 995, originalAmountCents: 0 })?.paidCents).toBe(2189)
    expect(planRefund({ ...paidOrder, paid_amount_cents: null }, { amountCents: 995 })?.paidCents).toBe(1990)
  })

  it('累计部分退款后只回收剩余积分，超额金额封顶到剩余实收', () => {
    const order = { ...paidOrder, refunded_amount_cents: 2000, refunded_credits: 58 }
    expect(planRefund(order, { amountCents: 9999 })).toEqual({ full: true, paidCents: 2189, credits: 2, amountCents: 189 })
    expect(planRefund(order, { amountCents: 100 })).toEqual({ full: false, paidCents: 2189, credits: 2, amountCents: 100 })
  })

  it('无指定金额退剩余全部，零价和已退满不产生负退款金额', () => {
    expect(planRefund({ ...paidOrder, refunded_amount_cents: 3000 }, { amountCents: null })).toEqual({ full: true, paidCents: 2189, credits: 60, amountCents: 0 })
    expect(planRefund({ ...paidOrder, paid_amount_cents: 0, amount_cents: 0 }, { amountCents: 1 })).toEqual({ full: true, paidCents: 0, credits: 60, amountCents: 0 })
  })

  it.each(['pending', 'failed', 'refunded', 'canceled'] as const)('状态 %s 不规划再次退款', (status) => {
    expect(planRefund({ ...paidOrder, status }, { amountCents: null })).toBeNull()
  })

  it('按比例四舍五入；规划不修改订单快照', () => {
    const order = Object.freeze({ ...paidOrder, paid_amount_cents: 1990 })
    expect(planRefund(order, { amountCents: 500 })).toEqual({ full: false, paidCents: 1990, credits: 15, amountCents: 500 })
    expect(order.refunded_credits).toBe(0)
  })
})
