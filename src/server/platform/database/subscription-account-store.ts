import type { SubscriptionAccountStore } from '../../subscription-account-store'
import type { SubscriptionRow } from '../../types'
import type { RuntimeDatabase } from './contracts'
import { createD1Database } from './d1'
import { createPostgresDatabase, type PostgresConnection } from './postgres'

/** 固定原生查询只访问本人订阅，不复制入账或支付商逻辑。 */
function createStore(db: RuntimeDatabase, p: (index: number) => string): SubscriptionAccountStore {
  return {
    latest(userId) {
      return db.first<SubscriptionRow>(`SELECT * FROM subscriptions WHERE user_id=${p(1)}
        ORDER BY created_at DESC,id DESC LIMIT 1`, [userId])
    },
    live(userId, now) {
      // 保留原 SQL 三值逻辑：取消且结束为空会被排除，未取消且结束为空仍有效。
      return db.first<SubscriptionRow>(`SELECT * FROM subscriptions WHERE user_id=${p(1)}
        AND status IN ('active','past_due') AND NOT (cancel_at_period_end=1 AND current_period_end<${p(2)})
        ORDER BY created_at DESC,id DESC LIMIT 1`, [userId, now])
    },
    setCancel({ subscriptionId, userId, cancel, now }) {
      // 身份过滤与三项状态写入在同句完成，缺失或非本人不返回伪成功。
      return db.first<SubscriptionRow>(`UPDATE subscriptions SET cancel_at_period_end=${p(1)},
        state_at=${p(2)},updated_at=${p(3)} WHERE id=${p(4)} AND user_id=${p(5)} RETURNING *`,
      [cancel ? 1 : 0, now, now, subscriptionId, userId])
    },
  }
}

/** Workers 直接使用 D1 原生绑定。 */
export function createD1SubscriptionAccountStore(db: D1Database): SubscriptionAccountStore {
  return createStore(createD1Database(db), () => '?')
}

/** PG 保留整数取消标记，不设置全局类型转换。 */
export function createPostgresSubscriptionAccountStore(connection: PostgresConnection): SubscriptionAccountStore {
  return createStore(createPostgresDatabase(connection), index => `$${index}`)
}
