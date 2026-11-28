import type { OrderRow } from './domain/rows'

export interface BillingLedgerEntry {
  id: string
  delta: number
  reason: string
  ref_id: string | null
  note: string | null
  created_at: string
}

export interface ExpiringCredits {
  credits: number
  expiresAt: string
}

/** 账单查询只接收具体身份及分页参数，不承担任何入账或订阅写入。 */
export interface BillingQueryStore {
  listLedger(userId: string, limit: number, offset: number): Promise<BillingLedgerEntry[]>
  listExpiring(userId: string, now: string): Promise<ExpiringCredits[]>
  balance(userId: string): Promise<number | null>
  listOrders(userId: string, limit: number, offset: number): Promise<OrderRow[]>
  findOrder(id: string, userId: string): Promise<OrderRow | null>
  firstSubscriptionOrderId(subscriptionId: string, userId: string): Promise<string | null>
}
