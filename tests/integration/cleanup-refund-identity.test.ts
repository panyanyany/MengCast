import { describe, expect, it } from 'vitest'
import { createD1CleanupRefundIdentityStore, createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

/** 两位账户与空ID记录都是真实schema行，初始三账均为零。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    for (const id of ['owner', 'other', '']) {
      await h.seed({ userId: id, orderId: `order:${id}`, generationId: id === '' ? '' : `task:${id}` })
    }
  } catch (error) { await h.close(); throw error }
  const calls: { sql: string; parameters: unknown[] }[] = []
  let original: unknown, stack: string | undefined
  /** 观察实际驱动调用，不替换查询效果或返回行。 */
  async function observe<T>(sql: string, parameters: unknown[], execute: () => Promise<T>) {
    calls.push({ sql, parameters })
    try { return await execute() } catch (error) {
      original = error
      stack = error instanceof Error ? error.stack : undefined
      throw error
    }
  }
  /** 绑定后仍包装真实prepared statement，原始first异常直接传播。 */
  function statement(target: D1PreparedStatement, sql: string, parameters: unknown[] = []): D1PreparedStatement {
    return new Proxy(target, { get(value, key) {
      if (key === 'bind') return (...args: unknown[]) => statement(value.bind(...args), sql, args)
      const method = Reflect.get(value, key)
      if (key === 'first') return (...args: unknown[]) => observe(sql, parameters, async () => Reflect.apply(method, value, args))
      return typeof method === 'function' ? method.bind(value) : method
    } })
  }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
    if (key === 'prepare') return (sql: string) => statement(target.prepare(sql), sql)
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = h.pool && new Proxy(h.pool, { get(target, key) {
    if (key === 'query') return (sql: string, parameters: unknown[]) => observe(sql, parameters, () => target.query(sql, parameters))
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const store = d1 ? createD1CleanupRefundIdentityStore(d1) : createPostgresCleanupRefundIdentityStore(pool!)
  return { ...h, store, calls, original: () => original, stack: () => stack }
}

/** 全表快照兼容故障场景的实际改名，不改变被测业务SQL或数据库行。 */
async function snapshot(h: Awaited<ReturnType<typeof setup>>, renamed = false) {
  const result: Record<string, unknown[]> = {}
  for (const table of ['users', 'generations', 'uploads', 'orders', 'sessions', 'credit_ledger', 'credit_grants',
    'credit_allocations', 'subscriptions', 'deleted_accounts', 'takedown_requests', 'admin_audit', 'email_outbox',
    'media_cleanup_operations', 'media_cleanup_targets', 'blocked_media']) {
    const actual = renamed && table === 'generations' ? 'identity_generations_unavailable' : table
    const order = table === 'media_cleanup_targets' ? 'operation_id,kind,target_id' : '1,2'
    result[table] = await h.database.query(`SELECT * FROM ${actual} ORDER BY ${order}`)
  }
  return result
}

/** 每次能力只执行一条真实SELECT，并复用完整业务/财务快照证明零写。 */
async function read(h: Awaited<ReturnType<typeof setup>>, generationId: string, userId: string) {
  const before = await snapshot(h), count = h.calls.length
  const result = await h.store.readIdentity(generationId, userId)
  expect(h.calls.length - count).toBe(1)
  const call = h.calls[count]
  expect(call.parameters).toEqual([generationId, userId])
  expect(call.sql).toMatch(/FROM users u LEFT JOIN generations g ON g.id=/)
  expect(await snapshot(h)).toEqual(before)
  return result
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}清理退款当前身份`, () => {
  it('缺用户整个null，缺任务保真实账户，不按错误owner隐藏存在任务', async () => {
    const h = await setup(backend)
    try {
      expect(await read(h, 'task:owner', 'missing')).toBeNull()
      expect(await read(h, 'missing', 'owner')).toEqual({ user: { id: 'owner', status: 'active' }, generation: null })
      expect(await read(h, 'task:other', 'owner')).toEqual({ user: { id: 'owner', status: 'active' },
        generation: { id: 'task:other', userId: 'other', status: 'queued', refunded: 0, removedAt: null } })
    } finally { await h.close() }
  })

  it('active/banned/deleted原状态都返回，下次普通读看见变化而不推断退款资格', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['active', 'banned', 'deleted']) {
        await h.database.execute(`UPDATE users SET status=${h.d1 ? '?' : '$1'} WHERE id='owner'`, [status])
        expect(await read(h, 'task:owner', 'owner')).toEqual({ user: { id: 'owner', status },
          generation: { id: 'task:owner', userId: 'owner', status: 'queued', refunded: 0, removedAt: null } })
        expect(await read(h, 'missing', 'owner')).toEqual({ user: { id: 'owner', status }, generation: null })
      }
    } finally { await h.close() }
  })

  it('任务状态/退款数字/removed NULL空串时间完整保留，不提供业务完成证明', async () => {
    const h = await setup(backend)
    try {
      for (const status of ['queued', 'processing', 'succeeded', 'failed']) {
        for (const refunded of [0, 1]) {
          // 只构造身份字段读边界，不声称refund flag就是已完成财务退款。
          await h.database.execute(`UPDATE generations SET status=${h.d1 ? '?' : '$1'},refunded=${h.d1 ? '?' : '$2'} WHERE id='task:owner'`, [status, refunded])
          expect(await read(h, 'task:owner', 'owner')).toEqual({ user: { id: 'owner', status: 'active' },
            generation: { id: 'task:owner', userId: 'owner', status, refunded, removedAt: null } })
        }
      }
      for (const removedAt of [null, '', '2035-01-01T00:00:00.000Z']) {
        await h.database.execute(`UPDATE generations SET removed_at=${h.d1 ? '?' : '$1'} WHERE id='task:owner'`, [removedAt])
        expect(await read(h, 'task:owner', 'owner')).toEqual({ user: { id: 'owner', status: 'active' },
          generation: { id: 'task:owner', userId: 'owner', status: 'failed', refunded: 1, removedAt } })
      }
    } finally { await h.close() }
  })

  it('空字符串ID与真实NULL不同，参数注入不扩大任何一侧查询', async () => {
    const h = await setup(backend)
    try {
      expect(await read(h, '', '')).toEqual({ user: { id: '', status: 'active' },
        generation: { id: '', userId: '', status: 'queued', refunded: 0, removedAt: null } })
      expect(await read(h, "task:owner' OR 1=1 --", 'owner')).toEqual({ user: { id: 'owner', status: 'active' }, generation: null })
      expect(await read(h, 'task:owner', "owner' OR 1=1 --")).toBeNull()
    } finally { await h.close() }
  })

  it('真实未知读错保原driver对象stack且全部业务行不变', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE generations RENAME TO identity_generations_unavailable')
      const before = await snapshot(h, true)
      const error: unknown = await h.store.readIdentity('task:owner', 'owner').catch((error: unknown) => error)
      expect(h.original()).toBeInstanceOf(Error)
      expect(error).toBe(h.original())
      expect(error instanceof Error ? error.message : '').toMatch(/generations/)
      expect(error instanceof Error ? error.stack : undefined).toBe(h.stack())
      expect(h.stack()).toBeTruthy()
      expect(h.calls).toHaveLength(1)
      expect(await snapshot(h, true)).toEqual(before)
    } finally { await h.close() }
  })
})
