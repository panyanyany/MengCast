import type { OrderRow } from './domain/rows'
import type { BillingLedgerEntry } from './billing-query-store'
import type { EmailOutboxRow } from './email-outbox-store'

export interface AdminOrderFilter {
  status?: string
  provider?: string
  q?: string
  limit: number
  offset: number
}
export type AdminOrderListRow = OrderRow & { user_email: string }

/** 客服时间线只返回事件和邮件摘要，不包含支付商客户payload或邮件参数。 */
export interface AdminOrderDetail {
  order: AdminOrderListRow & { user_credits: number }
  events: { id: string; provider: string; event_id: string; event_type: string; status: string; error: string | null; created_at: string }[]
  ledger: Omit<BillingLedgerEntry, 'ref_id'>[]
  audit: { id: string; action: string; detail: string | null; created_at: string; admin_email: string | null }[]
  emails: Pick<EmailOutboxRow, 'id' | 'template' | 'to_email' | 'status' | 'last_error' | 'created_at' | 'sent_at'>[]
}

/** 管理员跨用户查询，不借用本人账单过滤条件。 */
export interface AdminOrderQueryStore {
  findOrder(orderId: string): Promise<OrderRow | null>
  listOrders(filter: AdminOrderFilter): Promise<AdminOrderListRow[]>
  findOrderDetail(orderId: string): Promise<AdminOrderDetail | null>
}
