import type { PaymentRenewalCommit } from '../../payments/fulfillment-store'
import { sha256Hex } from '../../util'

/** 核对实际账户、付款和流水身份；错误示范：仅靠 kind 无法证明账务归属。 */
export async function paymentRenewalIdentity(command: PaymentRenewalCommit) {
  const r = command.renewal, sub = r.expected, order = r.order, event = order.event
  const id = `ord_${(await sha256Hex(`${sub.provider}:${event.providerPaymentId}`)).slice(0, 24)}`
  // 原生边界核对全部账户和付款身份，不能把调用方快照当成所有权证据。
  if (command.accountIds.length !== 1 || command.accountIds[0] !== sub.user_id
    || command.event.provider !== sub.provider || command.event.orderId !== id || order.id !== id
    || !event.providerPaymentId || r.subscription.current_order_id !== id
    || command.event.now !== order.now || (order.status !== 'paid' && order.status !== 'pending')
    || (event.subscription && event.subscription.providerSubscriptionId !== sub.provider_subscription_id)
    || r.ledger.userId !== sub.user_id || r.ledger.delta !== sub.credits_per_month
    || r.ledger.reason !== 'subscription' || r.ledger.refId !== id || r.ledger.idempotencyKey !== `order:${id}`)
    throw new Error('Subscription renewal identity mismatch')
  return { r, sub, order, event, id }
}
