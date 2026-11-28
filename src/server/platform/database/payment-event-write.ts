import type { PaymentEventRecord } from '../../payments/fulfillment-store'
import { createId } from '../../util'

/** 仅在平台内部构造事件 INSERT；各后端使用原生参数标记，不翻译外部 SQL。 */
export function paymentEventWrite(backend: 'd1' | 'postgres', event: PaymentEventRecord) {
  return {
    sql: `INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,error,payload,created_at)
      VALUES (${Array.from({ length: 9 }, (_, index) => backend === 'd1' ? '?' : `$${index + 1}`).join(',')})`,
    parameters: [createId('pev'), event.provider, event.eventId, event.eventType, event.orderId, event.status, event.error, event.payload.slice(0, 20000), event.now],
  }
}
