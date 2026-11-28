import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { ledgerStatements } from '#/server/credits'
import { isCheckViolation } from '#/server/platform/database/errors'
import { d1Shim, migrate } from './d1-sqlite'

/** 真实迁移保留任务与账务，专用失败快照断言必须回滚整个批次。 */
test('失败退款 guard 迁移保留业务数据并提供精确原子断言', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite, 1, 23)
    const db = d1Shim(sqlite) as unknown as D1Database
    sqlite.exec(`INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com','2026-10-27');
      INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,created_at,updated_at)
      VALUES ('g','u','default','short',5,10,'upload','mock','queued','2026-10-27','2026-10-27')`)
    await db.batch(ledgerStatements(db, {
      userId: 'u', delta: 10, reason: 'admin_adjust', idempotencyKey: 'initial',
    }))
    const snapshot = () => ['users', 'generations', 'credit_ledger', 'credit_grants']
      .map((table) => sqlite.prepare(`SELECT * FROM ${table}`).all())
    const before = snapshot()
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='generation_failure_guard'").get()).toBeUndefined()
    migrate(sqlite, 24, 24)
    expect(snapshot()).toEqual(before)
    expect(sqlite.prepare('PRAGMA table_info(generation_failure_guard)').all())
      .toEqual([expect.objectContaining({ name: 'ok', type: 'INTEGER', notnull: 1 })])
    const failure = await db.batch([
      db.prepare("UPDATE generations SET status='failed',refunded=1 WHERE id='g'"),
      ...ledgerStatements(db, {
        userId: 'u', delta: 5, reason: 'admin_adjust', idempotencyKey: 'rollback',
      }),
      db.prepare('INSERT INTO generation_failure_guard VALUES (0)'),
    ]).catch((error: unknown) => error)
    expect(isCheckViolation(failure, 'generation_failure_snapshot_guard')).toBe(true)
    expect(isCheckViolation(failure, 'credit_allocation_guard')).toBe(false)
    expect(failure).toBeInstanceOf(Error)
    expect(snapshot()).toEqual(before)
    await db.batch([
      db.prepare('INSERT INTO generation_failure_guard VALUES (1)'),
      db.prepare('DELETE FROM generation_failure_guard'),
    ])
    expect(sqlite.prepare('SELECT * FROM generation_failure_guard').all()).toEqual([])
    expect(snapshot()).toEqual(before)
  } finally { sqlite.close() }
})
