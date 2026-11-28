import type { OrderRow } from './domain/rows'

export interface RefundInput {
  refundKey: string // 同一笔退款重试时不变（支付商 refund id）
  amountCents: number | null // null = 全额退剩余部分
  originalAmountCents?: number | null
  note: string
}

type RefundableOrder = Pick<
  OrderRow,
  'status' | 'credits' | 'amount_cents' | 'paid_amount_cents' | 'refunded_amount_cents' | 'refunded_credits'
>

/** 按实收比例规划本笔退款；调用方须传入锁后或原子校验的订单快照。 */
export function planRefund(order: RefundableOrder, refund: Pick<RefundInput, 'amountCents' | 'originalAmountCents'>) {
  if (order.status !== 'paid') return null
  const paidCents = refund.originalAmountCents || order.paid_amount_cents || order.amount_cents
  const remainingCredits = order.credits - order.refunded_credits
  const remainingCents = Math.max(0, paidCents - order.refunded_amount_cents)
  const full = refund.amountCents === null || refund.amountCents >= remainingCents || paidCents <= 0
  // 全额时退款金额封顶到剩余实收，避免净收入被记成负数
  if (full) return { full, paidCents, credits: remainingCredits, amountCents: remainingCents }
  const credits = Math.min(remainingCredits, Math.round((order.credits * refund.amountCents!) / paidCents))
  return { full, paidCents, credits, amountCents: refund.amountCents! }
}

