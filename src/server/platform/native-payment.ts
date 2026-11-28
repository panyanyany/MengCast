import { createDisputeStore } from './database/dispute-store'
import { requestRiskRefund } from '../payments/risk-refund'
import { notifyDispute } from '../notifications'
import type { Pool } from 'pg'
import { site } from '#/config/site'
import { createPaymentStore } from './database/payment-store'
import { createPostgresRefundStore } from './database/postgres-refund-store'
import type { RuntimeSettings } from '../settings'
import { notifyOrderPaid, type NotificationDependencies } from '../notifications'
import { expectedProductId } from '../order-payment-helpers'
import type { PaymentEventDependencies } from '../orders'
import type { PaymentConfiguration } from '../payments'

/** 所有原生付款入口共享同一完整领域依赖，不复制付款/退款策略。 */
export function createNativePayment(pool: Pool, services: {
  payment: { configuration: PaymentConfiguration }
  loadSettings(): Promise<Pick<RuntimeSettings, 'referralRewardCredits'>>
}, notifications: NotificationDependencies): PaymentEventDependencies {
  // 仅将现商家商品配置转换成原入账核对所需的普通映射，不复制支付/退款策略。
  const paymentConfiguration = services.payment.configuration
  const payment: PaymentEventDependencies = { store: createPaymentStore({ backend: 'postgres', pool: pool }),
    risk: { disputes: createDisputeStore({ backend: 'postgres',pool }),
      requestFraudRefund: (order,key) => requestRiskRefund(paymentConfiguration,order,key),
      notifyRisk: input => notifyDispute(notifications,input) },
    refunds: createPostgresRefundStore(pool), siteDomain: site.domain,
    expectedProductId: (provider, id) => expectedProductId(paymentConfiguration, provider, id),
    referralCredits: async () => (await services.loadSettings()).referralRewardCredits,
    notifyPaid: id => notifyOrderPaid(notifications, id) }
  return payment
}
