import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createD1CreditTransactions } from '#/server/platform/database/d1-transactions'
import type { CreditTransactions, CreditTransactionStep } from '#/server/platform/database/transactions'
import { d1Shim, migrate } from './d1-sqlite'

let sqlite: DatabaseSync
let transactions: CreditTransactions

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  migrate(sqlite)
  sqlite.exec("INSERT INTO users (id, email, credits, created_at) VALUES ('u1', 'u1@example.com', 0, '2026-01-01')")
  transactions = createD1CreditTransactions(d1Shim(sqlite) as unknown as D1Database)
})
afterEach(() => sqlite.close())

// 检查账务的三个真实持久化结果，不依赖适配器的内部调用次数。
function balances() {
  return sqlite.prepare(`SELECT credits,
    (SELECT COALESCE(SUM(delta), 0) FROM credit_ledger WHERE user_id = 'u1') AS ledger,
    (SELECT COALESCE(SUM(remaining), 0) FROM credit_grants WHERE user_id = 'u1') AS grants
    FROM users WHERE id = 'u1'`).get()
}

const credit: CreditTransactionStep = {
  kind: 'ledger', entry: { userId: 'u1', delta: 10, reason: 'purchase', idempotencyKey: 'order:o1' },
}

it('业务状态写入失败时，已经执行的入账、批次和余额全部回滚', async () => {
  await expect(transactions.execute({ accountIds: ['u1'], steps: [credit,
    { kind: 'write', sql: "UPDATE users SET email = NULL WHERE id = 'u1'" },
  ] })).rejects.toThrow('NOT NULL constraint failed: users.email')
  expect(balances()).toEqual({ credits: 0, ledger: 0, grants: 0 })
  expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_grants').get()).toEqual({ n: 0 })
})

it('未声明受影响账户或空账户列表时拒绝事务，不能留下未加锁的账务写入', async () => {
  for (const accountIds of [[], ['other'], ['u1', '']]) {
    await expect(transactions.execute({ accountIds, steps: [credit] })).rejects.toThrow('Invalid credit transaction accounts')
    expect(balances()).toEqual({ credits: 0, ledger: 0, grants: 0 })
  }
})

it('申报了错误的任务归属账户时拒绝退款，不修改真实账户积分', async () => {
  sqlite.exec(`INSERT INTO users (id, email, credits, created_at) VALUES ('u2', 'u2@example.com', 0, '2026-01-01');
    INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, refunded, created_at, updated_at)
    VALUES ('g1', 'u2', 't', 'short', 6, 5, 'upload', 'failed', 'mock', 1, '2026-01-01', '2026-01-01')`)
  await expect(transactions.execute({ accountIds: ['u1'], steps: [
    { kind: 'generationRefund', userId: 'u1', generationId: 'g1', note: 'failed' },
  ] })).rejects.toThrow('Credit transaction account mismatch')
  expect(sqlite.prepare("SELECT credits FROM users WHERE id = 'u2'").get()).toEqual({ credits: 0 })
})

it('重复业务键回滚前置状态写入，成功入账和扣费始终三方一致', async () => {
  const result = await transactions.execute({ accountIds: ['u1', 'u1'], steps: [
    { kind: 'write', sql: 'UPDATE users SET name = ? WHERE id = ?', parameters: ['paid', 'u1'] }, credit,
    { kind: 'ledger', entry: { userId: 'u1', delta: -4, reason: 'generation', idempotencyKey: 'generation:g1' } },
  ] })
  expect(result).toEqual({ writes: [{ changes: 1 }] })
  expect(balances()).toEqual({ credits: 6, ledger: 6, grants: 6 })
  await expect(transactions.execute({ accountIds: ['u1'], steps: [
    { kind: 'write', sql: "UPDATE users SET name = 'replayed' WHERE id = 'u1'" }, credit,
  ] })).rejects.toThrow('UNIQUE constraint failed: credit_ledger.idempotency_key')
  expect(sqlite.prepare("SELECT name FROM users WHERE id = 'u1'").get()).toEqual({ name: 'paid' })
  expect(balances()).toEqual({ credits: 6, ledger: 6, grants: 6 })
})

it('余额不足时不留下业务状态、扣费明细或负数余额', async () => {
  await transactions.execute({ accountIds: ['u1'], steps: [credit] })
  await expect(transactions.execute({ accountIds: ['u1'], steps: [
    { kind: 'write', sql: "UPDATE users SET name = 'submitted' WHERE id = 'u1'" },
    { kind: 'ledger', entry: { userId: 'u1', delta: -11, reason: 'generation', idempotencyKey: 'generation:g1' } },
  ] })).rejects.toThrow('CHECK constraint failed')
  expect(balances()).toEqual({ credits: 10, ledger: 10, grants: 10 })
  expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_allocations').get()).toEqual({ n: 0 })
  expect(sqlite.prepare("SELECT name FROM users WHERE id = 'u1'").get()).toEqual({ name: null })
})

it('追回与到期作废仍使用既有账务入口并保持三方一致', async () => {
  await transactions.execute({ accountIds: ['u1'], steps: [credit,
    { kind: 'clawback', entry: { userId: 'u1', maxAmount: 3, reason: 'order_refund', idempotencyKey: 'refund:o1' } },
  ] })
  expect(balances()).toEqual({ credits: 7, ledger: 7, grants: 7 })
  await transactions.execute({ accountIds: ['u1'], steps: [
    { kind: 'ledger', entry: { userId: 'u1', delta: 5, reason: 'signup_bonus', idempotencyKey: 'signup:u1', expiresAt: '2026-01-01' } },
    { kind: 'expire', userId: 'u1', now: '2026-01-02' },
  ] })
  expect(balances()).toEqual({ credits: 7, ledger: 7, grants: 7 })
})
