export interface AdminOperationsPage { limit: number; offset: number }
export interface AdminMessageRow {
  id: string; user_id: string | null; email: string; topic: string; message: string; status: string; created_at: string
}
/** 支付商原始payload不属于后台列表摘要。 */
export interface AdminPaymentEventSummary {
  id: string; provider: string; event_id: string; event_type: string; order_id: string | null; status: string; error: string | null; created_at: string
}
export interface AdminAuditEntry {
  id: string; admin_user_id: string; action: string; target_type: string; target_id: string; detail: string | null; created_at: string; admin_email: string | null
}
/** 跨用户后台普通读取；默认筛选与鉴权由HTTP入口决定，不包含写入能力。 */
export interface AdminOperationsStore {
  listMessages(filter: AdminOperationsPage & { status: string }): Promise<AdminMessageRow[]>
  listPaymentEvents(filter: AdminOperationsPage & { status?: string }): Promise<AdminPaymentEventSummary[]>
  listAudit(page: AdminOperationsPage): Promise<AdminAuditEntry[]>
}

/** 管理动作由可信入口提供标识；重复及不存在目标也各记录一次审计。 */
export interface AdminMessageStateCommand {
  adminUserId: string; messageId: string; status: 'open' | 'closed'; now: string; auditId: string
}
export interface AdminMessageStateStore {
  setStatus(command: AdminMessageStateCommand): Promise<void>
}
