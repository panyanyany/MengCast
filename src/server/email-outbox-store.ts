/** 已由邮件业务生成身份、归一语言并序列化参数的可信行；存储不渲染或发送邮件。 */
export interface EmailOutboxEnqueueRow {
  id: string
  dedupeKey: string
  template: string
  toEmail: string
  userId: string | null
  locale: string
  params: string
}
/** 纯持久化行供投递领域复用，不反向依赖邮件配置或Env。 */
export interface EmailOutboxRow {
  id: string
  dedupe_key: string
  template: string
  to_email: string
  user_id: string | null
  locale: string
  params: string
  subject: string | null
  status: 'pending' | 'sent' | 'failed' | 'skipped'
  attempts: number
  next_attempt_at: string
  provider_message_id: string | null
  last_error: string | null
  created_at: string
  sent_at: string | null
  delivery_claim: string | null
}
/** 投递结果仅描述持久化字段，不含外部发送实现。 */
export type EmailOutboxFinish =
  | { status: 'sent'; subject: string; messageId: string }
  | { status: 'pending' | 'failed'; subject: string | null; error: string; retryAt: string | null }
/** 整批入箱；本次随机claim由可信业务生成，重置attempts也不可复用旧身份。 */
export interface EmailOutboxStore {
  enqueue(command: { rows: readonly EmailOutboxEnqueueRow[]; configured: boolean; now: string }): Promise<string[]>
  /** 只读到期pending候选，按重试时间最多50项，不代表已领取。 */
  dueIds(now: string): Promise<string[]>
  /** 仅删除创建时间严格早于30天保留期的行。 */
  purge(now: string): Promise<number>
  /** 仅首次failed/skipped重置成功；清旧领取身份，后继必须生成新随机身份。 */
  reset(command: { id: string; now: string }): Promise<boolean>
  claim(command: { id: string; claim: string; now: string }): Promise<EmailOutboxRow | null>
  finish(command: { id: string; claim: string; now: string; result: EmailOutboxFinish }): Promise<boolean>
}
