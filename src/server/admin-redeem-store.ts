import type { RedeemCodeRow } from './redeem-store'

export interface AdminRedeemCreateCommand {
  adminUserId: string; auditId: string; now: string; batchId: string; codes: string[]
  credits: number; maxUses: number; creditValidDays: number | null; expiresAt: string | null; note: string
}
export interface AdminRedeemDisableCommand {
  adminUserId: string; auditId: string; now: string; code: string
}
/** 具体后台写入；随机码生成/校验在HTTP，只有精确码冲突可供调用方有限重试。 */
export interface AdminRedeemStore {
  createBatch(command: AdminRedeemCreateCommand): Promise<'created' | { status: 'code_exists'; cause: unknown }>
  disable(command: AdminRedeemDisableCommand): Promise<void>
}

export type AdminRedeemRow = RedeemCodeRow & { created_by: string; created_at: string }
export type AdminRedeemExportRow = Pick<AdminRedeemRow,
  'code' | 'batch_id' | 'credits' | 'max_uses' | 'used_count' | 'credit_valid_days' | 'expires_at' | 'note' | 'disabled_at' | 'created_at'>
/** 原生列表和固定十列导出；显示格式及CSV转义由HTTP入口负责。 */
export interface AdminRedeemQueryStore {
  list(filter: { batch?: string; q?: string; limit: number; offset: number }): Promise<AdminRedeemRow[]>
  exportBatch(batch?: string): Promise<AdminRedeemExportRow[]>
}
