import { describe, expect, it } from 'vitest'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { createPostgresCreditTransactions } from '../../src/server/platform/database/postgres-transactions'
import { createBusinessHarness } from './business-harness'
import { createD1AdminUserQueryStore, createPostgresAdminUserQueryStore } from '../../src/server/platform/database/admin-user-query-store'
import type { UserRow } from '../../src/server/types'
import type { AdminUserFilter } from '../../src/server/admin-user-query-store'

const page = { limit: 50, offset: 0 }
for (const backend of ['d1', 'postgres'] as const) describe(`后台用户列表 ${backend}`, () => {
  /** 每场景独占真实数据库，状态、登录和账单用真实行表达。 */
  async function setup() {
    const h = await createBusinessHarness(backend)
    const p = (i: number) => backend === 'd1' ? '?' : `$${i}`
    const users = [
      ['user-a', 'Alpha@example.com', 'user', 'active', 5, '2026-01-01', '2026-02-03'],
      ['user-b', 'beta@example.com', 'admin', 'active', 10, '2026-01-02', '2026-02-01'],
      ['user-c', 'gamma@example.com', 'user', 'banned', 10, '2026-01-03', null],
      ['user-d', 'delta@example.com', 'user', 'deleted', 0, '2026-01-04', '2026-02-02'],
    ] as const
    const transactions = h.d1 ? createD1CreditTransactions(h.d1) : createPostgresCreditTransactions(h.pool!)
    for (const [id, email, role, status, credits, created, login] of users) {
      await h.database.execute(`INSERT INTO users(id,email,role,status,created_at,last_login_at)
        VALUES (${Array.from({ length: 6 }, (_, i) => p(i + 1)).join(',')})`, [id, email, role, status, created, login])
      // 排序余额也经真正原生账务入口建立，保持流水、批次与缓存余额一致。
      if (credits > 0) await transactions.execute({ accountIds: [id], steps: [{ kind: 'ledger', entry: {
        userId: id, delta: credits, reason: 'admin_adjust', idempotencyKey: `fixture:admin-users:${id}`,
      } }] })
    }
    for (const [id, user, status] of [['paid', 'user-a', 'paid'], ['refund', 'user-a', 'refunded'],
      ['pending', 'user-b', 'pending'], ['failed', 'user-b', 'failed'], ['deleted-paid', 'user-d', 'refunded']])
      await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,created_at,updated_at)
        VALUES (${p(1)},${p(2)},'mock','starter',1,100,'USD',${p(3)},'now','now')`, [id, user, status])
    const store = h.d1 ? createD1AdminUserQueryStore(h.d1) : createPostgresAdminUserQueryStore(h.pool!)
    return { ...h, store, ids: async (filter: Partial<AdminUserFilter> = {}) => (await store.listUsers({ ...page, ...filter })).map((row) => row.id) }
  }
  it('默认包含deleted且created降序，付费数为数字仅含paid/refunded', async () => {
    const h = await setup()
    try {
      const rows = await h.store.listUsers(page)
      expect(rows.map((row) => row.id)).toEqual(['user-d', 'user-c', 'user-b', 'user-a'])
      expect(rows.map((row) => row.paid_orders)).toEqual([1, 0, 0, 2])
      const user = await h.database.first<UserRow>('SELECT * FROM users WHERE id=\'user-a\'')
      expect(rows[3]).toEqual({ ...user!, paid_orders: 2 })
    } finally { await h.close() }
  })
  it('组合过滤、邮箱和id小写trim，以及原LIKE通配符语义', async () => {
    const h = await setup()
    try {
      expect(await h.ids({ status: 'active', role: 'user', paying: '1', q: '  ALPHA@  ' })).toEqual(['user-a'])
      expect(await h.ids({ q: ' USER-B ' })).toEqual(['user-b'])
      expect(await h.ids({ role: 'admin' })).toEqual(['user-b'])
      expect(await h.ids({ paying: '1' })).toEqual(['user-d', 'user-a'])
      expect(await h.ids({ paying: '0' })).toEqual(['user-d', 'user-c', 'user-b', 'user-a'])
      expect(await h.ids({ q: '%' })).toEqual(['user-d', 'user-c', 'user-b', 'user-a'])
      expect(await h.ids({ q: '_' })).toEqual(['user-d', 'user-c', 'user-b', 'user-a'])
    } finally { await h.close() }
  })
  it.each([
    ['created', ['user-d', 'user-c', 'user-b', 'user-a']],
    ['login', ['user-a', 'user-d', 'user-b', 'user-c']],
    ['credits', ['user-c', 'user-b', 'user-a', 'user-d']],
    ['unknown SQL; DROP TABLE users', ['user-d', 'user-c', 'user-b', 'user-a']],
  ])('排序%s受控且login空值最后', async (sort, ids) => {
    const h = await setup()
    try { expect(await h.ids({ sort: String(sort) })).toEqual(ids) } finally { await h.close() }
  })
  it('分页及无结果，不新增状态白名单拒绝；恶意外部值均为绑定参数', async () => {
    const h = await setup()
    try {
      expect(await h.ids({ limit: 2, offset: 1 })).toEqual(['user-c', 'user-b'])
      expect(await h.ids({ offset: 50 })).toEqual([])
      expect(await h.ids({ status: 'unrecognized' })).toEqual([])
      expect(await h.ids({ q: "' OR 1=1 --" })).toEqual([])
      expect(await h.ids({ status: "active' OR 1=1 --" })).toEqual([])
      expect(await h.ids({ role: "user' OR 1=1 --" })).toEqual([])
      expect(await h.ids()).toHaveLength(4)
    } finally { await h.close() }
  })
  it('真实查询故障保留驱动对象和stack，不能返回空用户列表', async () => {
    const h = await setup()
    try {
      await h.database.execute('ALTER TABLE orders RENAME TO missing_orders')
      let original: unknown
      function observe(statement: D1PreparedStatement): D1PreparedStatement {
        return new Proxy(statement, { get(target, key) {
          if (key === 'bind') return (...args: unknown[]) => observe(target.bind(...args))
          if (key === 'all') return async () => {
            try { return await target.all() } catch (error) { original = error; throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      }
      const store = h.d1 ? createD1AdminUserQueryStore(new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => observe(target.prepare(sql))
        return Reflect.get(target, key)
      } })) : createPostgresAdminUserQueryStore({ async query(sql, parameters) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { original = error; throw error }
      } })
      await expect(store.listUsers(page)).rejects.toSatisfy((error: unknown) => error === original)
      expect(original).toBeInstanceOf(Error)
      expect((original as Error).stack).toContain('orders')
    } finally { await h.close() }
  })
})
