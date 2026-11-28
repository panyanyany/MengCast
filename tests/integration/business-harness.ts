import { DatabaseSync } from 'node:sqlite'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import { createD1Database } from '../../src/server/platform/database/d1'
import { createPostgresDatabase } from '../../src/server/platform/database/postgres'
import type { RuntimeDatabase } from '../../src/server/platform/database/contracts'
import { d1Shim, kvShim, migrate } from '../unit/d1-sqlite'
import { createPostgresHarness } from './postgres-harness'

export type BusinessBackend = 'd1' | 'postgres'
export interface BusinessSeed {
  userId: string
  orderId: string
  generationId: string
}
const now = '2026-10-27T00:00:00.000Z'

/** 每个场景独占数据库；平台原生句柄只供待迁移的入口装配，绝不把 PG 伪装成 D1。 */
export async function createBusinessHarness(backend: BusinessBackend, env: Record<string, string | undefined> = process.env) {
  if (backend !== 'd1' && backend !== 'postgres') throw new Error('Unknown business test backend')
  const sqlite = backend === 'd1' ? new DatabaseSync(':memory:') : undefined
  const postgres = backend === 'postgres' ? await createPostgresHarness(env) : undefined
  const d1 = sqlite ? d1Shim(sqlite) as unknown as D1Database : undefined
  try {
    if (sqlite) migrate(sqlite)
    if (postgres) {
      const client = await postgres.pool.connect()
      try { await migratePostgres(client) } finally { client.release() }
    }
  } catch (error) {
    try {
      if (sqlite) sqlite.close()
      if (postgres) await postgres.close()
    } catch {
      // 初始化已失败；清理故障不能覆盖导致失败的原始异常和堆栈。
    }
    throw error
  }
  const database: RuntimeDatabase = d1 ? createD1Database(d1) : createPostgresDatabase(postgres!.pool)
  // 仅生成本设施自己声明的参数标记，不接受业务 SQL 并进行方言重写。
  const values = (count: number) => Array.from({ length: count }, (_, i) => backend === 'd1' ? '?' : `$${i + 1}`).join(',')
  let closing: Promise<void> | undefined
  return {
    backend, database, d1, pool: postgres?.pool, schema: postgres?.schema,
    kv: kvShim(),
    /** 种子只建立账户、待付订单和排队任务，账务变动必须由真正业务或领域事务执行。 */
    async seed(seed: BusinessSeed) {
      await database.execute(`INSERT INTO users(id,email,created_at) VALUES (${values(3)})`, [seed.userId, `${seed.userId}@example.com`, now])
      await database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at) VALUES (${values(9)})`,
        [seed.orderId, seed.userId, 'mock', 'starter', 10, 100, 'USD', now, now])
      await database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,created_at,updated_at) VALUES (${values(10)})`,
        [seed.generationId, seed.userId, 'default', 'short', 5, 10, 'upload', 'mock', now, now])
    },
    /** 同一快照核对余额、流水和批次；避免驱动 count 类型差异污染业务断言。 */
    async read(seed: BusinessSeed) {
      const marker = backend === 'd1' ? '?' : '$1'
      const user = await database.first<{ credits: number }>(`SELECT credits FROM users WHERE id=${marker}`, [seed.userId])
      const ledger = await database.query<{ delta: number }>(`SELECT delta FROM credit_ledger WHERE user_id=${marker}`, [seed.userId])
      const grants = await database.query<{ remaining: number }>(`SELECT remaining FROM credit_grants WHERE user_id=${marker}`, [seed.userId])
      const order = await database.first<{ status: string }>(`SELECT status FROM orders WHERE id=${marker}`, [seed.orderId])
      const generation = await database.first<{ status: string }>(`SELECT status FROM generations WHERE id=${marker}`, [seed.generationId])
      return { balance: user?.credits ?? null, ledger: ledger.reduce((n, row) => n + row.delta, 0), grants: grants.reduce((n, row) => n + row.remaining, 0), order: order?.status ?? null, generation: generation?.status ?? null }
    },
    /** 关闭只清理本场景持有资源，重复关闭不访问已关闭连接。 */
    close() {
      closing ??= (async () => { if (sqlite) sqlite.close(); if (postgres) await postgres.close() })()
      return closing
    },
  }
}
