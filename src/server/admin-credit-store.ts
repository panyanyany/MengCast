import { findPlan } from '../config/site'
import type { OrderRow } from './domain/rows'
import { ApiError } from './util'
import type { LedgerEntry } from './domain/ledger'

export interface AdminAdjustmentCommand {
  operationKey: string
  now: string
  adminUserId: string
  userId: string
  delta: number
  note: string
  expiresAt: string | null
}
export interface AdminAdjustmentStore {
  adjust(command: AdminAdjustmentCommand): Promise<void>
}

/** 一次人工操作固定流水键；独立 HTTP 操作由入口生成新的键。 */
export function adjustmentLedger(command: AdminAdjustmentCommand): LedgerEntry {
  return { userId: command.userId, delta: command.delta, reason: 'admin_adjust', refId: command.adminUserId,
    idempotencyKey: command.operationKey, note: command.note, expiresAt: command.expiresAt }
}

/** 审计身份与内容均由固定操作命令推导，用于证明完整自身操作而非仅看流水键。 */
export function adjustmentAudit(command: AdminAdjustmentCommand) {
  return { id: `audit:${command.operationKey}`, detail: JSON.stringify({ delta: command.delta, note: command.note, expiresAt: command.expiresAt }) }
}

export interface AdminMarkPaidCommand { orderId: string; adminUserId: string; auditId: string; note: string; now: string }
export interface AdminMarkPaidStore { markPaid(command: AdminMarkPaidCommand): Promise<void> }

export const markPaidFields = ['id', 'user_id', 'provider', 'package_id', 'credits', 'amount_cents', 'currency', 'status', 'subscription_id'] as const

export class AdminMarkPaidConflictError extends Error {
  constructor() { super('Admin mark-paid order snapshot changed'); this.name = 'AdminMarkPaidConflictError' }
}

/** 人工补单不创建订阅，不接受终态，也不触发邀请奖励。 */
export function assertMarkPaidOrder(order: OrderRow | null): asserts order is OrderRow {
  if (!order) throw new ApiError(404, 'not_found')
  if (order.status === 'paid' || order.status === 'refunded') throw new ApiError(409, 'order_already_paid')
  if (findPlan(order.package_id) || order.subscription_id) throw new ApiError(409, 'subscription_order_use_reconcile')
}

/** 与 webhook 使用完全相同的购买幂等键，通知由提交后的入口负责。 */
export function markPaidLedger(order: OrderRow, c: AdminMarkPaidCommand): LedgerEntry {
  return { userId: order.user_id, delta: order.credits, reason: 'purchase', refId: order.id,
    idempotencyKey: `order:${order.id}`, note: `admin mark-paid: ${c.note}` }
}
