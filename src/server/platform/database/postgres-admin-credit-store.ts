import { AdminMarkPaidConflictError, assertMarkPaidOrder, markPaidFields, markPaidLedger, type AdminMarkPaidStore } from '../../admin-credit-store'
import type { OrderRow } from '../../types'
import { lockPostgresAccounts } from './account-locks'
import type { PoolClient } from 'pg'
import { adjustmentAudit, adjustmentLedger, type AdminAdjustmentCommand, type AdminAdjustmentStore } from '../../admin-credit-store'
import { ApiError } from '../../util'
import type { RuntimeDatabase } from './contracts'
import { isCreditAllocationConflict, isLedgerIdempotencyConflict } from './errors'
import { applyPostgresLedger, InsufficientCreditsError } from './postgres-credits'
import { withPostgresTransaction } from './postgres-transactions'

/** 原生账户行锁串行化调整；审计失败与账务一起回滚。 */
export function createPostgresAdminAdjustmentStore(pool: { connect(): Promise<PoolClient> }): AdminAdjustmentStore {
  /** 分配归属与原始赠送配置均须一致，不要求批次当前剩余量未变。 */
  async function completed(db: RuntimeDatabase, c: AdminAdjustmentCommand) {
    const audit = adjustmentAudit(c)
    return Boolean(await db.first(`SELECT 1 FROM credit_ledger l JOIN admin_audit a ON a.id=$6
    WHERE l.idempotency_key=$1 AND l.user_id=$2 AND l.delta=$3 AND l.reason='admin_adjust'
      AND l.ref_id=$4 AND l.note=$5 AND a.admin_user_id=$4 AND a.action='credits.adjust'
      AND a.target_type='user' AND a.target_id=$2 AND a.detail=$7 AND a.created_at=$8
      AND (($3>0 AND EXISTS (SELECT 1 FROM credit_grants g WHERE g.user_id=l.user_id
        AND g.source=l.reason AND g.ref_id=l.ref_id AND g.amount=l.delta
        AND g.expires_at IS NOT DISTINCT FROM $9 AND g.created_at=l.created_at))
      OR ($3<0 AND (SELECT COALESCE(SUM(x.amount),0) FROM credit_allocations x
        WHERE x.ledger_key=l.idempotency_key)=-l.delta
        AND NOT EXISTS (SELECT 1 FROM credit_allocations x JOIN credit_grants g ON g.id=x.grant_id
          WHERE x.ledger_key=l.idempotency_key AND g.user_id<>l.user_id)))`,
    [c.operationKey, c.userId, c.delta, c.adminUserId, c.note, audit.id, audit.detail, c.now, c.expiresAt]))
  }
  return { async adjust(c) {
    try {
      await withPostgresTransaction(pool, async (db) => {
        // 单账户使用同一行锁；缺失必须在加锁读取时明确返回 404。
        if (!await db.first('SELECT id FROM users WHERE id=$1 FOR UPDATE', [c.userId])) throw new ApiError(404, 'not_found')
        if (await completed(db, c)) return
        await applyPostgresLedger(db, adjustmentLedger(c), c.now)
        const audit = adjustmentAudit(c)
        await db.execute(`INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at)
          VALUES ($1,$2,'credits.adjust','user',$3,$4,$5)`, [audit.id, c.adminUserId, c.userId, audit.detail, c.now])
      })
    } catch (error) {
      if (isLedgerIdempotencyConflict(error) || isCreditAllocationConflict(error)) {
        try {
          if (await withPostgresTransaction(pool, async (db) => {
            await db.first('SELECT id FROM users WHERE id=$1 FOR UPDATE', [c.userId])
            return completed(db, c)
          })) return
        } catch { /* 锁定或诊断失败均保留原始冲突。 */ }
      }
      if (error instanceof InsufficientCreditsError) throw new ApiError(400, 'insufficient_credits', '扣减后余额会小于 0')
      throw error
    }
  } }
}

/** 发现归属后取得账户锁，再复核完整订单资格；审计和付款账务共同提交。 */
export function createPostgresAdminMarkPaidStore(pool: { connect(): Promise<PoolClient> }): AdminMarkPaidStore {
  return { markPaid(c) { return withPostgresTransaction(pool, async db => {
    const order = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1', [c.orderId])
    assertMarkPaidOrder(order)
    await lockPostgresAccounts(db, [order.user_id])
    const current = await db.first<OrderRow>('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [c.orderId])
    assertMarkPaidOrder(current)
    if (markPaidFields.some(field => current[field] !== order[field])) throw new AdminMarkPaidConflictError()
    await applyPostgresLedger(db, markPaidLedger(current, c), c.now)
    await db.execute("UPDATE orders SET status='paid',paid_at=$1,updated_at=$1,paid_amount_cents=amount_cents WHERE id=$2", [c.now,current.id])
    await db.execute("INSERT INTO admin_audit(id,admin_user_id,action,target_type,target_id,detail,created_at) VALUES ($1,$2,'order.mark_paid','order',$3,$4,$5)",
      [c.auditId,c.adminUserId,current.id,JSON.stringify({ note: c.note }),c.now])
  }) } }
}
