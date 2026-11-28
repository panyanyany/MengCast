export interface AdminEmailSummary {
  id: string; dedupe_key: string; template: string; to_email: string; locale: string; subject: string | null
  status: string; attempts: number; next_attempt_at: string; provider_message_id: string | null
  last_error: string | null; created_at: string; sent_at: string | null
}
/** 后台跨用户邮件摘要；正文参数、发送和配置摘要不属于此只读能力。 */
export interface AdminEmailQueryStore {
  list(filter: { status?: string; q?: string; limit: number; offset: number }): Promise<AdminEmailSummary[]>
}
