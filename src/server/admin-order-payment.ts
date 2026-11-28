import { AdminMarkPaidConflictError, type AdminMarkPaidStore } from './admin-credit-store'
import { ApiError, createId, nowIso } from './util'

export interface AdminOrderPaymentDependencies {
  store: AdminMarkPaidStore
  notifyPaid(orderId: string): Promise<void>
}

/** 原生事务先提交补单及审计；通知只在提交后执行，备注仅校验非空而保留原文。 */
export async function markOrderPaid(deps: AdminOrderPaymentDependencies, adminUserId: string, orderId: string, note: string | undefined) {
  if (!note?.trim()) throw new ApiError(400, 'note_required')
  try {
    await deps.store.markPaid({ orderId, adminUserId, note, auditId: createId('aud'), now: nowIso() })
  } catch (error) {
    if (error instanceof AdminMarkPaidConflictError) throw new ApiError(409, 'order_changed', '订单已变化，请刷新后重新核对')
    throw error
  }
  await deps.notifyPaid(orderId)
}
