import type { RuntimeDatabase } from './contracts'
import { creditTransactionAccounts } from './transactions'

/** 在事务内取得全部账户锁后，才允许读取余额和执行领域步骤。 */
export async function lockPostgresAccounts(database: RuntimeDatabase, accountIds: readonly string[]): Promise<void> {
  const accounts = creditTransactionAccounts({ accountIds, steps: [] })
  // 逐行按 JS 字符串固定顺序加锁，避免数据库排序规则或 IN 查询计划改变锁顺序。
  for (const id of accounts) {
    const account = await database.first<{ id: string }>('SELECT id FROM users WHERE id=$1 FOR UPDATE', [id])
    if (!account) throw new Error('Credit transaction account does not exist')
  }
}
