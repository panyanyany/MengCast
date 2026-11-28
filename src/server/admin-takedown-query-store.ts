import type { TakedownRow, GenerationRow } from './domain/rows'

export type AdminTakedownRow = TakedownRow & {
  generation_status: GenerationRow['status'] | null
  generation_removed_at: string | null
  has_output: 0 | 1
  owner_email: string | null
}
/** 后台跨用户举报只读查询；保留缺失关联，权限和处理动作由各自入口负责。 */
export interface AdminTakedownQueryStore {
  list(filter: { status: string; limit: number; offset: number }): Promise<AdminTakedownRow[]>
}
