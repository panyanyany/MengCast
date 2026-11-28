import { isCheckViolation } from './errors'

// 只有命名邀请领取断言表示并发争抢，可省略奖励重试；其它账务失败必须保留原异常。
export async function batchWithOptional(db: D1Database, statements: D1PreparedStatement[], optional: D1PreparedStatement[]) {
  if (!optional.length) return db.batch(statements)
  try {
    return await db.batch([...statements, ...optional])
  } catch (error) {
    if (!isCheckViolation(error, 'referral_claim_guard')) throw error
    return db.batch(statements)
  }
}
