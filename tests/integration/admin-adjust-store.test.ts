import { describe, expect, it } from 'vitest'
import type { AdminAdjustmentCommand } from '../../src/server/admin-credit-store'
import { createD1AdminAdjustmentStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminAdjustmentStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const command = (operationKey = 'admin:one', delta = 17): AdminAdjustmentCommand => ({ operationKey, delta,
  userId: 'owner', adminUserId: 'admin', now: '2026-10-27T00:00:00.000Z', note: '补偿', expiresAt: null })
/** 同一业务合同直接使用真实两端账务，不模拟领域或存储。 */
async function setup(backend: BusinessBackend, failDiagnostic = false) {
  const h = await createBusinessHarness(backend)
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026-01-01'),('admin','admin@example.com','2026-01-01')")
  let original: unknown
  let proofs = 0
  const diagnosticError = new Error('diagnostic unavailable')
  /** 故障注入只阻断冲突后的诊断读取，原业务冲突仍由真实数据库产生。 */
  function watch(statement: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(statement, { get(target, property) {
      if (property === 'bind') return (...args: unknown[]) => watch(target.bind(...args))
      if (property === 'first' && failDiagnostic) return async () => {
        if (++proofs === 2) throw diagnosticError
        return target.first()
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  // 仅观测真实驱动抛出的对象，不模拟查询结果或领域步骤。
  const d1 = h.d1 && new Proxy(h.d1, { get(target, property) {
    if (property === 'prepare') return (sql: string) => sql.startsWith('SELECT 1 FROM credit_ledger')
      ? watch(target.prepare(sql)) : target.prepare(sql)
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
        if (failDiagnostic && typeof args[0] === 'string' && args[0].startsWith('SELECT 1 FROM credit_ledger') && ++proofs === 2) throw diagnosticError
        try { return await Reflect.apply(target.query, target, args) } catch (error) { original ??= error; throw error }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  return { ...h, original: () => original,
    store: backend === 'd1' ? createD1AdminAdjustmentStore(d1!) : createPostgresAdminAdjustmentStore(pool!) }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend} 后台调整原子合同`, () => {
  it('调整入账与稳定审计共同提交', async () => {
    const h = await setup(backend)
    try {
      await h.store.adjust(command())
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 17 })
      expect(await h.database.query('SELECT delta,ref_id,idempotency_key FROM credit_ledger'))
        .toEqual([{ delta: 17, ref_id: 'admin', idempotency_key: 'admin:one' }])
      expect(await h.database.query('SELECT id,admin_user_id,action,target_type,target_id,detail,created_at FROM admin_audit'))
        .toEqual([{ id: 'audit:admin:one', admin_user_id: 'admin', action: 'credits.adjust', target_type: 'user', target_id: 'owner',
          detail: '{"delta":17,"note":"补偿","expiresAt":null}', created_at: '2026-10-27T00:00:00.000Z' }])
    } finally { await h.close() }
  })
  it('独立操作可加扣，已消费赠送与已扣空操作仍可准确重放', async () => {
    const h = await setup(backend)
    try {
      const gift = { ...command(), expiresAt: '2035-01-01T00:00:00.000Z' }
      await h.store.adjust(gift)
      await h.store.adjust(command('admin:spend', -17))
      await h.store.adjust(gift)
      await h.store.adjust(command('admin:spend', -17))
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 0 })
      expect(await h.database.query('SELECT amount,remaining,expires_at FROM credit_grants'))
        .toEqual([{ amount: 17, remaining: 0, expires_at: gift.expiresAt }])
      expect(await h.database.query('SELECT delta FROM credit_ledger ORDER BY delta')).toEqual([{ delta: -17 }, { delta: 17 }])
      expect(await h.database.query('SELECT id FROM admin_audit ORDER BY id'))
        .toEqual([{ id: 'audit:admin:one' }, { id: 'audit:admin:spend' }])
    } finally { await h.close() }
  })
  it('缺失账户为404；余额不足为400且不留任何账务或审计', async () => {
    const h = await setup(backend)
    try {
      await expect(h.store.adjust({ ...command(), userId: 'missing' })).rejects.toMatchObject({ status: 404, code: 'not_found' })
      await expect(h.store.adjust(command('admin:debit', -1))).rejects.toMatchObject({ status: 400, code: 'insufficient_credits' })
      expect(await h.database.query('SELECT id FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT id FROM credit_grants')).toEqual([])
      expect(await h.database.query('SELECT * FROM credit_allocations')).toEqual([])
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it.each([17, -7])('审计尾部真实约束失败完整回滚调整 %s，并保留原对象', async (delta) => {
    const h = await setup(backend)
    try {
      await h.store.adjust(command('admin:seed', 10))
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER audit_tail BEFORE INSERT ON admin_audit
        BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_audit_guard'); END`)
      else await h.database.execute("ALTER TABLE admin_audit ADD CONSTRAINT unknown_audit_guard CHECK(action<>'credits.adjust') NOT VALID")
      const error = await h.store.adjust(command('admin:fault', delta)).catch((failure: unknown) => failure)
      expect(error).toBe(h.original())
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toHaveProperty('code', 'insufficient_credits')
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 10 })
      expect(await h.database.query('SELECT delta FROM credit_ledger')).toEqual([{ delta: 10 }])
      expect(await h.database.query('SELECT amount,remaining FROM credit_grants')).toEqual([{ amount: 10, remaining: 10 }])
      expect(await h.database.query('SELECT * FROM credit_allocations')).toEqual([])
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([{ id: 'audit:admin:seed' }])
    } finally { await h.close() }
  })
  it('未知赠送CHECK保留原对象，不能映射余额不足', async () => {
    const h = await setup(backend)
    try {
      if (backend === 'd1') await h.database.execute(`CREATE TRIGGER grant_fault BEFORE INSERT ON credit_grants
        BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: unknown_grant_guard'); END`)
      else await h.database.execute('ALTER TABLE credit_grants ADD CONSTRAINT unknown_grant_guard CHECK(amount=0)')
      const error = await h.store.adjust(command()).catch((failure: unknown) => failure)
      expect(error).toBe(h.original())
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toHaveProperty('code', 'insufficient_credits')
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 0 })
      expect(await h.database.query('SELECT id FROM credit_ledger')).toEqual([])
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([])
    } finally { await h.close() }
  })
  it('并发相同键只生效一次，独立键各自生效', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.allSettled([h.store.adjust(command()), h.store.adjust(command())])
      expect(results.some((result) => result.status === 'fulfilled')).toBe(true)
      await Promise.all([h.store.adjust(command('admin:two', 3)), h.store.adjust(command('admin:three', 5))])
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 25 })
      expect(await h.database.query('SELECT delta FROM credit_ledger ORDER BY delta')).toEqual([{ delta: 3 }, { delta: 5 }, { delta: 17 }])
      expect(await h.database.query('SELECT id FROM admin_audit ORDER BY id'))
        .toEqual([{ id: 'audit:admin:one' }, { id: 'audit:admin:three' }, { id: 'audit:admin:two' }])
    } finally { await h.close() }
  })
  it.each(['audit', 'grant', 'delta', 'owner', 'expiry', 'allocation', 'allocation-owner'])('不完整或不属自身的重放不能成功：%s', async (damage) => {
    const h = await setup(backend)
    try {
      await h.store.adjust(command())
      let replay = command()
      if (damage.startsWith('allocation')) {
        replay = command('admin:debit', -7)
        await h.store.adjust(replay)
        await h.database.execute(damage === 'allocation' ? "UPDATE credit_allocations SET amount=6 WHERE ledger_key='admin:debit'" : "UPDATE credit_grants SET user_id='admin'")
      }
      if (damage === 'audit') await h.database.execute("UPDATE admin_audit SET detail='{}'")
      if (damage === 'grant') await h.database.execute('UPDATE credit_grants SET amount=18')
      if (damage === 'delta') replay = command('admin:one', 18)
      if (damage === 'owner') replay = { ...replay, userId: 'admin' }
      if (damage === 'expiry') replay = { ...replay, expiresAt: '2035-01-01' }
      const before = await h.database.query('SELECT id,credits FROM users ORDER BY id')
      await expect(h.store.adjust(replay)).rejects.toBeInstanceOf(Error)
      expect(await h.database.query('SELECT id,credits FROM users ORDER BY id')).toEqual(before)
      expect(await h.database.query('SELECT id FROM admin_audit')).toHaveLength(damage.startsWith('allocation') ? 2 : 1)
    } finally { await h.close() }
  })

  it('并发重复扣空余额只生效一次，允许明确数据库冲突响应', async () => {
    const h = await setup(backend)
    try {
      await h.store.adjust(command('admin:seed', 17))
      const results = await Promise.allSettled([h.store.adjust(command('admin:debit', -17)), h.store.adjust(command('admin:debit', -17))])
      expect(results.some((result) => result.status === 'fulfilled')).toBe(true)
      expect(await h.database.first("SELECT credits FROM users WHERE id='owner'")).toEqual({ credits: 0 })
      expect(await h.database.query("SELECT delta FROM credit_ledger WHERE idempotency_key='admin:debit'")).toEqual([{ delta: -17 }])
      expect(await h.database.query("SELECT id FROM admin_audit WHERE id='audit:admin:debit'")).toHaveLength(1)
      expect(await h.database.query('SELECT amount FROM credit_allocations')).toEqual([{ amount: 17 }])
    } finally { await h.close() }
  })
  it('精确冲突后诊断故障保留原始数据库异常', async () => {
    const h = await setup(backend, true)
    try {
      await h.database.execute(`INSERT INTO credit_ledger(id,user_id,delta,reason,ref_id,idempotency_key,note,created_at)
        VALUES ('old','owner',17,'admin_adjust','admin','admin:one','补偿','2026-10-27T00:00:00.000Z')`)
      const error = await h.store.adjust(command()).catch((failure: unknown) => failure)
      expect(error).toBe(h.original())
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toHaveProperty('message', 'diagnostic unavailable')
      expect(await h.database.query('SELECT id FROM admin_audit')).toEqual([])
      expect(await h.database.query('SELECT id FROM credit_grants')).toEqual([])
    } finally { await h.close() }
  })

})
