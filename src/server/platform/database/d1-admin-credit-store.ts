import { AdminMarkPaidConflictError, assertMarkPaidOrder, markPaidFields, markPaidLedger, type AdminMarkPaidStore } from '../../admin-credit-store'
import type { OrderRow } from '../../types'
import { adjustmentAudit, adjustmentLedger, type AdminAdjustmentCommand, type AdminAdjustmentStore } from '../../admin-credit-store'
import { ledgerStatements } from '../../credits'
import { ApiError } from '../../util'
import { isCheckViolation, isCreditAllocationConflict, isLedgerIdempotencyConflict } from './errors'

/** 原生批次保证调整和审计同生共死；重放必须证明完整自身操作。 */
export function createD1AdminAdjustmentStore(db: D1Database): AdminAdjustmentStore {
  /** 不依赖当前剩余量，后续正常消费不会破坏已完成操作的证明。 */
  async function completed(c: AdminAdjustmentCommand) {
    const audit = adjustmentAudit(c)
    return Boolean(await db.prepare(`SELECT 1 FROM credit_ledger l JOIN admin_audit a ON a.id=?6
    WHERE l.idempotency_key=?1 AND l.user_id=?2 AND l.delta=?3 AND l.reason='admin_adjust'
      AND l.ref_id=?4 AND l.note=?5 AND a.admin_user_id=?4 AND a.action='credits.adjust'
      AND a.target_type='user' AND a.target_id=?2 AND a.detail=?7 AND a.created_at=?8
      AND ((?3>0 AND EXISTS (SELECT 1 FROM credit_grants g WHERE g.user_id=l.user_id
        AND g.source=l.reason AND g.ref_id=l.ref_id AND g.amount=l.delta
        AND g.expires_at IS ?9 AND g.created_at=l.created_at))
      OR (?3<0 AND (SELECT COALESCE(SUM(x.amount),0) FROM credit_allocations x
        WHERE x.ledger_key=l.idempotency_key)=-l.delta
        AND NOT EXISTS (SELECT 1 FROM credit_allocations x JOIN credit_grants g ON g.id=x.grant_id
          WHERE x.ledger_key=l.idempotency_key AND g.user_id<>l.user_id)))`).bind(
      c.operationKey, c.userId, c.delta, c.adminUserId, c.note, audit.id, audit.detail, c.now, c.expiresAt).first())
  }
  return { async adjust(c) {
    if (!await db.prepare('SELECT id FROM users WHERE id=?').bind(c.userId).first()) throw new ApiError(404, 'not_found')
    if (await completed(c)) return
    const audit = adjustmentAudit(c)
    try {
      await db.batch([...ledgerStatements(db, adjustmentLedger(c)),
        db.prepare(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES (?,?,'credits.adjust','user',?,?,?)`).bind(audit.id, c.adminUserId, c.userId, audit.detail, c.now)])
    } catch (error) {
      if (isLedgerIdempotencyConflict(error) || isCreditAllocationConflict(error)) {
        try { if (await completed(c)) return } catch { /* 诊断失败必须保留原始事务冲突。 */ }
      }
      if (c.delta < 0 && isCheckViolation(error, 'credit_allocation_guard')) throw new ApiError(400, 'insufficient_credits', '扣减后余额会小于 0')
      throw error
    }
  } }
}

/** 订单资格必须在批内重验，防止复活已退款订单。 */
export function createD1AdminMarkPaidStore(db: D1Database): AdminMarkPaidStore {
  return { async markPaid(c) {
    const order = await db.prepare('SELECT * FROM orders WHERE id=?').bind(c.orderId).first<OrderRow>()
    assertMarkPaidOrder(order)
    try {
      await db.batch([
        db.prepare(`INSERT INTO payment_guard(ok) SELECT EXISTS(SELECT 1 FROM orders WHERE
          ${markPaidFields.map(field => `${field} IS ?`).join(' AND ')})`).bind(...markPaidFields.map(field => order[field])),
        db.prepare('DELETE FROM payment_guard'), ...ledgerStatements(db, markPaidLedger(order, c)),
        db.prepare("UPDATE orders SET status='paid',paid_at=?,updated_at=?,paid_amount_cents=amount_cents WHERE id=?").bind(c.now,c.now,order.id),
        db.prepare("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at) VALUES (?,?,'order.mark_paid','order',?,?,?)")
          .bind(c.auditId,c.adminUserId,order.id,JSON.stringify({ note: c.note }),c.now),
      ])
    } catch (error) {
      if (isCheckViolation(error, 'payment_snapshot_guard')) {
        let current: OrderRow | null
        try { current = await db.prepare('SELECT * FROM orders WHERE id=?').bind(c.orderId).first<OrderRow>() } catch { throw error }
        assertMarkPaidOrder(current)
        throw new AdminMarkPaidConflictError()
      }
      throw error
    }
  } }
}
