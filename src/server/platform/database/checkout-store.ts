import type { CheckoutStore } from '../../checkout-store'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定原生 SQL 只持久化服务端命令，不包含支付、账务或订阅策略。 */
function createStore(db: RuntimeDatabase, p: (index: number) => string): CheckoutStore {
  return {
    async createPending(c) {
      await db.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,
        source,medium,campaign,country,device,attribution,created_at,updated_at)
        VALUES (${p(1)},${p(2)},${p(3)},${p(4)},${p(5)},${p(6)},${p(7)},'pending',
          ${p(8)},${p(9)},${p(10)},${p(11)},${p(12)},${p(13)},${p(14)},${p(15)})`,
      [c.id, c.userId, c.provider, c.packageId, c.credits, c.amountCents, c.currency,
        c.source, c.medium, c.campaign, c.country, c.device, c.attribution, c.now, c.now])
    },
    async saveSession(c) {
      const result = await db.execute(`UPDATE orders SET provider_session_id=${p(1)},updated_at=${p(2)}
        WHERE id=${p(3)} AND user_id=${p(4)}`, [c.sessionId, c.now, c.orderId, c.userId])
      return result.changes > 0
    },
    async markFailed(c) {
      // 外部创建失败可能晚于付款回调，只有仍待付的订单才能标记失败。
      const result = await db.execute(`UPDATE orders SET status='failed',updated_at=${p(1)}
        WHERE id=${p(2)} AND user_id=${p(3)} AND status='pending'`, [c.now, c.orderId, c.userId])
      return result.changes > 0
    },
    async rememberLocale(userId, locale) {
      const result = await db.execute(`UPDATE users SET locale=${p(1)} WHERE id=${p(2)}`, [locale, userId])
      return result.changes > 0
    },
  }
}

/** Workers 使用原生 D1 单语句写入和变化行数。 */
export function createD1CheckoutStore(database: D1Database): CheckoutStore {
  return createStore(createD1Database(database), () => '?')
}

/** PostgreSQL 使用原生参数标记，未知数据库错误直接传播。 */
export function createPostgresCheckoutStore(connection: PostgresConnection): CheckoutStore {
  return createStore(createPostgresDatabase(connection), index => `$${index}`)
}
