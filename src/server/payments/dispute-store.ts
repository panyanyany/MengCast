import type { DisputeEvent, PaymentProviderId } from './types'
import type { PaymentEventRecord } from './fulfillment-store'
import type { DisputedOrder } from './dispute-policy'

/** 读取用于定位；处理必须在事务内复核快照、账务与事件去重。 */
export interface DisputeStore {
  findOrder(provider: PaymentProviderId, paymentId: string | null, orderId: string | null): Promise<DisputedOrder | null>
  apply(order: DisputedOrder, event: DisputeEvent, record: PaymentEventRecord): Promise<{ status: 'processed' | 'duplicate' | 'ignored'; credits: number }>
}
