import type { Pool } from 'pg'
import { ledgerStatements } from '../../credits'
import { SubscriptionGrantConflictError, type SubscriptionGrantCommand, type SubscriptionGrantContext, type SubscriptionGrantStore } from '../../payments/fulfillment-store'
import type { SubscriptionRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { isCheckViolation } from './errors'
import { createPostgresDatabase } from './postgres'
import { applyPostgresLedger } from './postgres-credits'
import { withPostgresAccountTransaction } from './postgres-transactions'
import { sameSubscriptionSnapshot, subscriptionSnapshotGuard } from './subscription-snapshot'

const orderColumns = ['id', 'user_id', 'provider', 'status', 'subscription_id', 'credits'] as const
type Source = { backend: 'd1'; database: D1Database } | { backend: 'postgres'; pool: Pool }

/** 固定身份与账务约束，月份和有效期算法由公共政策负责。 */
function validate({ expected: { subscription: sub, order }, plan, now }: SubscriptionGrantCommand) {
  if (order && (order.id !== sub.current_order_id || order.user_id !== sub.user_id
    || order.provider !== sub.provider || order.subscription_id !== sub.id)) throw new Error('Subscription grant order identity mismatch')
  if (!sub.next_grant_at || sub.next_grant_at > now) throw new Error('Subscription grant is not due')
  if (plan.kind !== 'stop' && (sub.status !== 'active' || order?.status !== 'paid'
    || !sub.current_period_start || !sub.current_period_end || plan.grantsDone !== sub.grants_done + 1))
    throw new Error('Subscription grant qualification mismatch')
  if (plan.kind === 'grantValid' && (plan.ledger.userId !== sub.user_id || plan.ledger.refId !== order?.id
    || plan.ledger.reason !== 'subscription' || plan.ledger.delta !== sub.credits_per_month || plan.ledger.delta <= 0
    || plan.ledger.idempotencyKey !== `subscription_grant:${order?.id}:${sub.grants_done}`
    || !plan.ledger.expiresAt || plan.ledger.expiresAt <= now)) throw new Error('Subscription grant ledger identity mismatch')
}

/** 原生月度补发能力；资格和账务同一事务，不产生支付事件。 */
export function createSubscriptionGrantStore(source: Source): SubscriptionGrantStore {
  const database = source.backend === 'd1' ? createD1Database(source.database) : createPostgresDatabase(source.pool)
  const p = (i: number) => source.backend === 'd1' ? '?' : `$${i}`
  /** 当期订单必须从数据库读取；不存在也是后续提交必须保护的快照。 */
  async function readContext(db: RuntimeDatabase, id: string, lock = false): Promise<SubscriptionGrantContext | null> {
    const subscription = await db.first<SubscriptionRow>(`SELECT * FROM subscriptions WHERE id=${p(1)}${lock ? ' FOR UPDATE' : ''}`, [id])
    if (!subscription) return null
    const order = subscription.current_order_id ? await db.first<NonNullable<SubscriptionGrantContext['order']>>(
      `SELECT ${orderColumns.join(',')} FROM orders WHERE id=${p(1)}${lock ? ' FOR UPDATE' : ''}`, [subscription.current_order_id]) : null
    return { subscription, order }
  }
  return {
    async scanDueSubscriptions(now, userId) {
      return (await database.query<{ id: string }>(`SELECT id FROM subscriptions WHERE next_grant_at<=${p(1)}
        ${userId === undefined ? '' : `AND user_id=${p(2)}`} ORDER BY next_grant_at,id LIMIT 50`,
      userId === undefined ? [now] : [now, userId])).map(row => row.id)
    },
    findGrantContext: id => readContext(database, id),
    async grantSubscriptionMonth(command) {
      validate(command)
      const { expected: { subscription: sub, order }, plan, now } = command
      const cursor = plan.kind === 'stop' ? sub.grants_done : plan.grantsDone
      if (source.backend === 'd1') {
        const db = source.database
        const orderGuard = order ? db.prepare(`INSERT INTO subscription_guard(ok) SELECT CASE WHEN EXISTS
          (SELECT 1 FROM orders WHERE ${orderColumns.map(key => `${key} IS ?`).join(' AND ')}) THEN 1 ELSE 0 END`)
          .bind(...orderColumns.map(key => order[key])) : db.prepare(`INSERT INTO subscription_guard(ok)
          SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM orders WHERE id=?) THEN 1 ELSE 0 END`).bind(sub.current_order_id)
        const statements = [subscriptionSnapshotGuard(db, sub), orderGuard, db.prepare('DELETE FROM subscription_guard')]
        if (plan.kind === 'grantValid') {
          statements.push(...ledgerStatements(db, plan.ledger), db.prepare('UPDATE orders SET credits=credits+?,updated_at=? WHERE id=?')
            .bind(plan.ledger.delta, now, order!.id))
        }
        statements.push(db.prepare('UPDATE subscriptions SET grants_done=?,next_grant_at=?,updated_at=? WHERE id=?')
          .bind(cursor, plan.nextGrantAt, now, sub.id))
        try { await db.batch(statements) } catch (error) {
          if (isCheckViolation(error, 'subscription_snapshot_guard')) throw new SubscriptionGrantConflictError(sub.id)
          throw error
        }
        return
      }
      await withPostgresAccountTransaction(source.pool, [sub.user_id], async db => {
        // 先账户锁再行锁；未迁移的旧写入同样不能在核对与提交之间改变资格。
        const current = await readContext(db, sub.id, true)
        if (!sameSubscriptionSnapshot(current?.subscription ?? null, sub)
          || (order ? !current?.order || orderColumns.some(key => current.order![key] !== order[key]) : current?.order != null))
          throw new SubscriptionGrantConflictError(sub.id)
        if (plan.kind === 'grantValid') {
          await applyPostgresLedger(db, plan.ledger, now)
          await db.execute('UPDATE orders SET credits=credits+$1,updated_at=$2 WHERE id=$3', [plan.ledger.delta, now, order!.id])
        }
        await db.execute('UPDATE subscriptions SET grants_done=$1,next_grant_at=$2,updated_at=$3 WHERE id=$4', [cursor, plan.nextGrantAt, now, sub.id])
      })
    },
  }
}
