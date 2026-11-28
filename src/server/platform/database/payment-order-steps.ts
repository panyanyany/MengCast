import type { PaymentOrderCommit } from '../../payments/fulfillment-store'
import { subscriptionColumns } from './subscription-snapshot'
import { paymentEventWrite } from './payment-event-write'
import { creditTransactionAccounts, type CreditTransactionStep } from './transactions'

/** 两库仅共用已决定的写入内容；锁、断言与执行保持原生实现。 */
export function paymentOrderSteps(backend: 'd1' | 'postgres', command: PaymentOrderCommit): CreditTransactionStep[] {
  const p = (index: number) => backend === 'd1' ? '?' : `$${index}`
  const eventWrite = (record: typeof command.event) => paymentEventWrite(backend, record)
  const steps: CreditTransactionStep[] = []
  // 失败事件允许重试；成功事件再次插入必须触发原生唯一冲突，不能悄悄提交新账务。
  steps.push({ kind: 'write', sql: `DELETE FROM payment_events WHERE provider=${p(1)} AND event_id=${p(2)} AND status='failed'`, parameters: [command.event.provider, command.event.eventId] })
  steps.push({ kind: 'write', ...eventWrite(command.event) })
  if (command.ledger) steps.push({ kind: 'ledger', entry: command.ledger })
  if (command.kind === 'activation') {
    const a = command.activation, sub = a.subscription, order = a.order
    // 命令只能激活同一账户与订单的首付，不接受与账务或支付商无关的订阅行。
    if (command.order.id !== order.id
      || command.ledger.userId !== order.user_id || command.ledger.delta !== order.credits
      || command.ledger.reason !== 'subscription' || command.ledger.idempotencyKey !== `order:${order.id}`
      || command.ledger.refId !== order.id || sub.user_id !== order.user_id || sub.current_order_id !== order.id
      || sub.provider !== command.event.provider || sub.plan_id !== order.package_id
      || sub.credits_per_month !== order.credits || sub.amount_cents !== order.amount_cents || sub.currency !== order.currency)
      throw new Error('Subscription activation identity mismatch')
    steps.push({ kind: 'write', sql: `INSERT INTO subscriptions (${subscriptionColumns.join(',')}) VALUES (${subscriptionColumns.map((_, i) => p(i + 1)).join(',')})`, parameters: subscriptionColumns.map((key) => sub[key]) })
  }
  const { id, mode, event, now } = command.order
  steps.push(mode === 'paid' ? {
    kind: 'write', sql: `UPDATE orders SET status='paid', paid_at=${p(1)}, updated_at=${p(2)},
      provider_order_id=COALESCE(${p(3)},provider_order_id), provider_payment_id=COALESCE(${p(4)},provider_payment_id),
      paid_amount=${p(5)}, paid_currency=${p(6)}, paid_amount_cents=${p(7)}${command.activation ? `, subscription_id=${p(8)}` : ''} WHERE id=${p(command.activation ? 9 : 8)}`,
    parameters: [now, now, event.providerOrderId, event.providerPaymentId, event.paidAmount, event.paidCurrency, event.paidAmountCents, ...(command.activation ? [command.activation.subscription.id] : []), id],
  } : {
    kind: 'write', sql: `UPDATE orders SET provider_order_id=COALESCE(${p(1)},provider_order_id), provider_payment_id=COALESCE(${p(2)},provider_payment_id), updated_at=${p(3)} WHERE id=${p(4)}`,
    parameters: [event.providerOrderId, event.providerPaymentId, now, id],
  })
  creditTransactionAccounts({ accountIds: command.accountIds, steps })

  return steps
}
