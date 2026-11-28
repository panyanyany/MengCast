import type { AdminAdjustmentStore } from './admin-credit-store'
import { ApiError, createId, nowIso } from './util'

export interface AdminAdjustmentInput {
  delta?: number
  note?: string
  expiresInDays?: number | null
}

/** 共用人工调整入口：保持原校验顺序，每次独立调用只生成一次命令身份和时间。 */
export async function adjustAdminCredits(store: AdminAdjustmentStore, adminUserId: string, userId: string, body: AdminAdjustmentInput) {
  const delta = Number(body.delta)
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100000) throw new ApiError(400, 'invalid_delta')
  const note = (body.note ?? '').trim()
  if (!note) throw new ApiError(400, 'note_required')
  // 只有补发可设有效期；扣减不能携带有效天数。
  const days = body.expiresInDays == null ? null : Number(body.expiresInDays)
  if (days !== null && (delta < 0 || !Number.isInteger(days) || days < 1 || days > 3650)) throw new ApiError(400, 'invalid_expiry')
  const now = nowIso()
  const expiresAt = days ? new Date(Date.parse(now) + days * 86400_000).toISOString() : null
  // 重放由存储基于固定命令证明，入口不能捕获未知错误后用新键重试。
  await store.adjust({ userId, adminUserId, delta, note, expiresAt, now, operationKey: `admin:${createId('adj')}` })
}
