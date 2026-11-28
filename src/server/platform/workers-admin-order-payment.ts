import type { AdminOrderPaymentDependencies } from '../admin-order-payment'
import { notifyOrderPaid } from './workers-notifications'
import { createD1AdminMarkPaidStore } from './database/d1-admin-credit-store'

/** Workers补单复用同一原子账务及审计合同，只在事务提交后通知。 */
export function createWorkersAdminOrderPaymentDependencies(env: Env): AdminOrderPaymentDependencies {
  return { store: createD1AdminMarkPaidStore(env.DB), notifyPaid: id => notifyOrderPaid(env, id) }
}
