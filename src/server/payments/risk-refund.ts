import type { PaymentConfiguration } from '../payments'
import { createStripeProvider } from './stripe'
import { assertProviderRefundAllowed } from '../orders'
import type { DisputedOrder } from './dispute-policy'
import { ApiError } from '../util'

/** 预警退款只使用有明确幂等合同的Stripe；其它支付商继续人工核对。 */
export async function requestRiskRefund(config: PaymentConfiguration, order: DisputedOrder, key: string): Promise<string> {
  if (order.provider !== 'stripe') return '该支付商未启用幂等自动退款，请到后台核对'
  const provider = createStripeProvider(config)
  if (!provider?.refund || !order.provider_payment_id) return '缺少支付商退款能力或付款编号，请到后台核对'
  const remaining = (order.paid_amount_cents ?? order.amount_cents)-order.refunded_amount_cents
  if (remaining <= 0) return '已无可退款金额'
  try {
    assertProviderRefundAllowed(order)
    const result = await provider.refund({ orderId: order.id,packageId: order.package_id,providerPaymentId: order.provider_payment_id,
      amountCents: remaining,fullAmount: true,currency: order.paid_currency ?? order.currency,reason: 'early fraud warning',idempotencyKey: key })
    return `已提交退款（${result.status}），订单和积分等待退款回调确认`
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return `退款被支付商拒绝，请到后台核对：${error.code}`
    throw error
  }
}
