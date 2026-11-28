import type { EmailOutboxRow } from './email-outbox-store'

/** 开发调试保留参数原串；HTTP层负责过滤必填、归一化和JSON.parse。 */
export type DevEmailRow = Pick<EmailOutboxRow, 'id' | 'dedupe_key' | 'template' | 'to_email' | 'user_id' | 'locale'
  | 'params' | 'subject' | 'status' | 'attempts' | 'provider_message_id' | 'last_error'>

/** 只读投影不发信、不认领、不重试；NULL过滤器表示不限定该维度。 */
export interface DevEmailQueryStore {
  list(filters: { to: string | null; ref: string | null }): Promise<DevEmailRow[]>
}
