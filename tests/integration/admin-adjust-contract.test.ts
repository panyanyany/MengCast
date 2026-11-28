import { adjustAdminCredits as workersAdjustAdminCredits } from '../../src/server/platform/workers-admin-adjustment'
import { describe, expect, it } from 'vitest'
import { adjustAdminCredits, type AdminAdjustmentInput } from '../../src/server/admin-credit-adjustment'
import { createD1AdminAdjustmentStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminAdjustmentStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 只观测实际数据库错误对象，两端均执行共用服务和原生事务。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026-01-01'),('admin','admin@example.com','2026-01-01')")
  let original: unknown
  const d1 = h.d1 && new Proxy(h.d1, { get(target, property) {
    if (property === 'batch') return async (...args: Parameters<D1Database['batch']>) => {
      try { return await target.batch(...args) } catch (error) { original ??= error; throw error }
    }
    const value = Reflect.get(target, property)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = h.pool && { async connect() {
    const client = await h.pool!.connect()
    return new Proxy(client, { get(target, property) {
      if (property === 'query') return async (...args: unknown[]) => {
        try { return await Reflect.apply(target.query, target, args) } catch (error) { original ??= error; throw error }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  const store = backend === 'd1' ? createD1AdminAdjustmentStore(d1!) : createPostgresAdminAdjustmentStore(pool!)
  return { ...h, original: () => original, adjust: (body: AdminAdjustmentInput, userId = 'owner') => adjustAdminCredits(store, 'admin', userId, body) }
}
/** 完整业务快照覆盖账户、原始批次、分配、流水和审计，证明没有部分提交。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>) {
  const rows = []
  for (const table of ['users', 'credit_grants', 'credit_allocations', 'credit_ledger', 'admin_audit']) rows.push(await h.database.query(`SELECT * FROM ${table}`))
  return rows
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 共用后台调整入口`, () => {
  it('独立调用使用不同操作键，修剪备注并按同一次命令时间计算有效期', async () => {
    const h = await setup(backend)
    try {
      await Promise.all([h.adjust({ delta: 17, note: ' 补偿 ', expiresInDays: 7 }), h.adjust({ delta: 17, note: ' 补偿 ', expiresInDays: 7 })])
      await h.adjust({ delta: -4, note: '更正' })
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 30 })
      const ledger = await h.database.query<{ idempotency_key: string }>('SELECT idempotency_key FROM credit_ledger')
      expect(new Set(ledger.map((row) => row.idempotency_key)).size).toBe(3)
      expect(ledger.every((row) => row.idempotency_key.startsWith('admin:adj_'))).toBe(true)
      const audits = await h.database.query<{ detail: string; created_at: string }>('SELECT detail,created_at FROM admin_audit')
      expect(audits).toHaveLength(3)
      for (const row of audits) {
        const detail = JSON.parse(row.detail)
        if (detail.delta > 0) {
          expect(detail.note).toBe('补偿')
          expect(Date.parse(detail.expiresAt) - Date.parse(row.created_at)).toBe(7 * 86400_000)
        } else expect(detail).toEqual({ delta: -4, note: '更正', expiresAt: null })
      }
    } finally { await h.close() }
  })
  it('保持校验顺序和边界，缺用户404与余额不足400均不留半操作', async () => {
    const h = await setup(backend)
    try {
      const invalid = [
        [{}, 'invalid_delta'],
        [{ delta: 1 }, 'note_required'],
        [{ delta: 0, note: '', expiresInDays: 0 }, 'invalid_delta'],
        [{ delta: 100001, note: '补偿' }, 'invalid_delta'],
        [{ delta: 1.5, note: '补偿' }, 'invalid_delta'],
        [{ delta: 1, note: ' ', expiresInDays: 0 }, 'note_required'],
        [{ delta: -1, note: '扣减', expiresInDays: 1 }, 'invalid_expiry'],
        [{ delta: 1, note: '补偿', expiresInDays: 0 }, 'invalid_expiry'],
        [{ delta: 1, note: '补偿', expiresInDays: 3651 }, 'invalid_expiry'],
      ] as const
      for (const [body, code] of invalid) await expect(h.adjust(body)).rejects.toMatchObject({ status: 400, code })
      await expect(h.adjust({ delta: 1, note: '补偿' }, 'missing')).rejects.toMatchObject({ status: 404, code: 'not_found' })
      await h.adjust({ delta: 17, note: '补偿' })
      const before = await snapshot(h)
      await expect(h.adjust({ delta: -18, note: '扣减' })).rejects.toMatchObject({ status: 400, code: 'insufficient_credits' })
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
  it.each([5, -3])('真实审计尾部故障回滚调整%s，未知错误对象和堆栈不被共用服务替换', async (delta) => {
    const h = await setup(backend)
    try {
      await h.adjust({ delta: 17, note: '补偿' })
      const before = await snapshot(h)
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit
        BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_audit_guard'); END`)
      else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT unknown_audit_guard CHECK(action<>'credits.adjust') NOT VALID")
      const error = await h.adjust({ delta, note: '补偿' }).catch((failure: unknown) => failure)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(h.original())
      expect(error).toHaveProperty('stack', expect.any(String))
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
})
it('旧D1句柄薄桥接也执行共用服务的原子调整', async () => {
  const h = await setup('d1')
  try {
    await workersAdjustAdminCredits(h.d1!, 'admin', 'owner', { delta: 5, note: '补偿' })
    expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 5 })
    expect(await h.database.query('SELECT action FROM admin_audit')).toEqual([{ action: 'credits.adjust' }])
  } finally { await h.close() }
})
