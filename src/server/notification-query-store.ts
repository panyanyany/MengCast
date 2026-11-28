import type { GenerationRow, OrderRow, UserRow, TakedownRow } from './domain/rows'

export type NotificationRecipient = Pick<UserRow, 'id' | 'email' | 'locale'>

/** 通知只读取业务对象和有效收件人；各次普通查询不承诺同一快照。 */
export interface NotificationQueryStore {
  generationById(id: string): Promise<GenerationRow | null>
  paidOrderById(id: string): Promise<OrderRow | null>
  activeRecipient(userId: string): Promise<NotificationRecipient | null>
}

/** 提醒候选与阶段写入独立于三个通知对象查询；窗口由业务计算后绑定。 */
export interface NotificationReminderStore {
  dueReminders(command: { dueBefore: string; takedownId?: string }): Promise<TakedownRow[]>
  advanceReminder(command: { id: string; stage: number }): Promise<boolean>
}
