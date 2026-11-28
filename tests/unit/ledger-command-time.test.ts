import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { isCheckViolation } from '../../src/server/platform/database/errors'
import { d1Shim, migrate } from './d1-sqlite'

const NOW = '2035-01-01T00:00:00.000Z'
let sqlite: DatabaseSync
let db: D1Database
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  migrate(sqlite)
  db = d1Shim(sqlite) as unknown as D1Database
  sqlite.prepare("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com',?)").run(NOW)
})
afterEach(() => sqlite.close())

/** 外部命令时间与真实系统时钟分离，不用假时钟掩盖被测参数是否生效。 */
function post(delta: number, key: string, expiresAt: string | null = null) {
  const entry: LedgerEntry = { userId: 'owner', delta, reason: delta > 0 ? 'purchase' : 'generation',
    refId: key, idempotencyKey: key, expiresAt }
  return db.batch(ledgerStatements(db, entry, NOW))
}

it('恰到期批次作废，晚1ms批次可扣；入账、作废和扣费共用命令时间', async () => {
  await post(7, 'expired', NOW)
  await post(5, 'available', '2035-01-01T00:00:00.001Z')
  await post(-5, 'generation:one')
  expect(sqlite.prepare(`SELECT g.ref_id,a.amount FROM credit_allocations a
    JOIN credit_grants g ON g.id=a.grant_id`).all()).toEqual([{ ref_id: 'available', amount: 5 }])
  expect(sqlite.prepare('SELECT reason,delta,created_at FROM credit_ledger ORDER BY rowid').all()).toEqual([
    { reason: 'purchase', delta: 7, created_at: NOW }, { reason: 'purchase', delta: 5, created_at: NOW },
    { reason: 'expire', delta: -7, created_at: NOW }, { reason: 'generation', delta: -5, created_at: NOW },
  ])
  expect(sqlite.prepare('SELECT ref_id,remaining,created_at FROM credit_grants ORDER BY ref_id').all()).toEqual([
    { ref_id: 'available', remaining: 0, created_at: NOW }, { ref_id: 'expired', remaining: 0, created_at: NOW },
  ])
  expect(sqlite.prepare('SELECT credits FROM users').get()).toEqual({ credits: 0 })
  expect(sqlite.prepare('SELECT SUM(delta) AS total FROM credit_ledger').get()).toEqual({ total: 0 })
})

it('只有恰到期余额时扣费失败，同批到期流水和批次清零也回滚', async () => {
  await post(7, 'expired', NOW)
  const before = sqlite.prepare('SELECT * FROM credit_grants').all()
  const error = await post(-1, 'generation:rejected').catch((failure: unknown) => failure)
  expect(isCheckViolation(error, 'credit_allocation_guard')).toBe(true)
  expect(sqlite.prepare('SELECT * FROM credit_grants').all()).toEqual(before)
  expect(sqlite.prepare('SELECT reason,delta FROM credit_ledger').all()).toEqual([{ reason: 'purchase', delta: 7 }])
  expect(sqlite.prepare('SELECT * FROM credit_allocations').all()).toEqual([])
  expect(sqlite.prepare('SELECT credits FROM users').get()).toEqual({ credits: 7 })
})

it('省略命令时间保持旧两参调用，用真实当前时间正常加扣', async () => {
  const before = Date.now()
  await db.batch(ledgerStatements(db, { userId: 'owner', delta: 3, reason: 'purchase', idempotencyKey: 'legacy:credit' }))
  await db.batch(ledgerStatements(db, { userId: 'owner', delta: -1, reason: 'generation', idempotencyKey: 'legacy:debit' }))
  const after = Date.now()
  const rows = sqlite.prepare('SELECT created_at FROM credit_ledger ORDER BY rowid').all()
  for (const row of rows) {
    expect(Date.parse(String(row.created_at))).toBeGreaterThanOrEqual(before)
    expect(Date.parse(String(row.created_at))).toBeLessThanOrEqual(after)
  }
  expect(sqlite.prepare('SELECT remaining,created_at FROM credit_grants').get()).toEqual({ remaining: 2, created_at: rows[0]!.created_at })
  expect(sqlite.prepare('SELECT credits FROM users').get()).toEqual({ credits: 2 })
  expect(sqlite.prepare('SELECT SUM(delta) AS total FROM credit_ledger').get()).toEqual({ total: 2 })
})
