import { site } from '#/config/site'
import { notifyOrderPaid } from './workers-notifications'
import { expectedProductId } from '../order-payment-helpers'
import { getWorkersOrderProvider as getOrderProvider } from './workers-payment-providers'
import type { ReconcileSweepDependencies } from '../reconcile'
import { getSettings } from './workers-settings'
import { createD1RefundStore } from './database/d1-refund-store'
import { createPaymentStore } from './database/payment-store'
import { createD1ReconcileStore } from './database/reconcile-store'

/** Workers入口集中装配查单与统一入账能力；共用流程不识别Env或选择数据库。 */
export function createWorkersReconcileDependencies(env: Env): ReconcileSweepDependencies {
  return {
    store: createD1ReconcileStore(env.DB),
    providerFor: id => getOrderProvider(env, id),
    payment: {
      store: createPaymentStore({ backend: 'd1', database: env.DB }), siteDomain: site.domain,
      expectedProductId: (provider, id) => expectedProductId(env, provider, id),
      referralCredits: async () => (await getSettings(env)).referralRewardCredits,
      notifyPaid: orderId => notifyOrderPaid(env, orderId), refunds: createD1RefundStore(env.DB),
    },
  }
}
