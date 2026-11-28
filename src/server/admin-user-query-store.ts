import type { BillingLedgerEntry } from './billing-query-store'
import type { UserRow, OrderRow, GenerationRow, SubscriptionRow } from './domain/rows'

export interface AdminUserFilter {
  q?: string
  status?: string
  role?: string
  paying?: string
  sort?: string
  limit: number
  offset: number
}

/** 管理员查询保留现有用户字段；付费订单数包含已退款订单。 */
export interface AdminUserQueryStore {
  findUserDetail(userId: string): Promise<AdminUserDetail | null>
  listUsers(filter: AdminUserFilter): Promise<(UserRow & { paid_orders: number })[]>
}

/** 详情保留原始领域行，生成公开字段映射由HTTP边界承担。 */
export interface AdminUserDetail {
  user: UserRow
  orders: OrderRow[]
  ledger: (BillingLedgerEntry & { user_id: string; idempotency_key: string })[]
  grants: { id: string; source: string; ref_id: string | null; amount: number; remaining: number; expires_at: string | null; created_at: string }[]
  generations: GenerationRow[]
  spend: { currency: string; orders: number; paid_cents: number; refunded_cents: number }[]
  generationStats: { status: GenerationRow['status']; n: number; credits: number }[]
  audit: { id: string; action: string; detail: string | null; created_at: string; admin_email: string | null }[]
  subscriptions: SubscriptionRow[]
}
