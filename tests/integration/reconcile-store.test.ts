import { describe, expect, it } from 'vitest'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T01:00:00.000Z'
const cutoff = '2026-10-27T00:59:50.000Z'
const command = { orderId: 'o', now, cutoff }

/** 每例独占真实数据库，认领无需账务账户锁。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  await h.seed({ userId: 'u', orderId: 'o', generationId: 'g' })
  let original: unknown
  let beforeUpdate: (() => Promise<void>) | undefined
  const capture = async <T>(work: () => Promise<T>) => {
    try { return await work() } catch (error) { original = error; throw error }
  }
  // 仅在真实驱动执行前注入竞争，或记录驱动原错误；领域能力不替换。
  const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
    if (key === 'prepare') return (sql: string) => {
      const statement = target.prepare(sql)
      if (!sql.startsWith('UPDATE orders')) return statement
      return new Proxy(statement, { get(prepared, property) {
        if (property === 'bind') return (...args: unknown[]) => {
          const bound = prepared.bind(...args)
          return new Proxy(bound, { get(command, method) {
            if (method === 'first') return async <T>() => {
              await beforeUpdate?.()
              return capture(() => command.first<T>())
            }
            const value = Reflect.get(command, method)
            return typeof value === 'function' ? value.bind(command) : value
          } })
        }
        const value = Reflect.get(prepared, property)
        return typeof value === 'function' ? value.bind(prepared) : value
      } })
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const store = d1 ? createD1ReconcileStore(d1) : createPostgresReconcileStore({ async query(sql, args) {
    if (sql.startsWith('UPDATE orders')) await beforeUpdate?.()
    return capture(() => h.pool!.query(sql, args))
  } })
  return { ...h, store, error: () => original, beforeUpdate: (work: () => Promise<void>) => { beforeUpdate = work } }
}

describe.each(['d1', 'postgres'] as const)('%s 主动查单原子认领', (backend) => {
  it('首次空时间可认领，同刻十个请求只有一个成功', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all(Array.from({ length: 10 }, () => h.store.claim(command)))
      expect(results.filter(result => result.status === 'claimed')).toHaveLength(1)
      expect(results.filter(result => result.status === 'throttled')).toHaveLength(9)
    } finally { await h.close() }
  })

  it('未到期节流，恰边界认领；零间隔同刻仍可再次认领并返回最新字段', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`UPDATE orders SET last_reconciled_at='2026-10-27T00:59:50.001Z'`)
      expect(await h.store.claim(command)).toEqual({ status: 'throttled' })
      await h.database.execute(`UPDATE orders SET last_reconciled_at='${cutoff}',provider_session_id='fresh',package_id='new'`)
      const result = await h.store.claim(command)
      expect(result.status).toBe('claimed')
      if (result.status === 'claimed') {
        expect(result.order.provider_session_id).toBe('fresh')
        expect(result.order.package_id).toBe('new')
        expect(result.order.last_reconciled_at).toBe(now)
      }
      expect((await h.store.claim({ ...command, cutoff: now })).status).toBe('claimed')
    } finally { await h.close() }
  })

  it.each(['paid', 'refunded', 'missing', 'failed'])('%s 保留既有资格语义', async (status) => {
    const h = await setup(backend)
    try {
      if (status === 'missing') await h.database.execute('DELETE FROM orders')
      else await h.database.execute(`UPDATE orders SET status='${status}'`)
      expect((await h.store.claim(command)).status).toBe(status === 'failed' ? 'claimed' : 'skipped')
      if (status !== 'failed') {
        expect(await h.database.first('SELECT last_reconciled_at FROM orders')).toEqual(status === 'missing' ? null : { last_reconciled_at: null })
      }
    } finally { await h.close() }
  })

  it('执行更新前出现真实 mismatch 事件，条件更新拒绝且不推进时间', async () => {
    const h = await setup(backend)
    try {
      h.beforeUpdate(async () => {
        await h.database.execute(`INSERT INTO payment_events(id,provider,event_id,event_type,order_id,status,payload,created_at)
          VALUES ('e','mock','e','paid','o','mismatch','{}','${now}')`)
      })
      expect(await h.store.claim(command)).toEqual({ status: 'review' })
      expect(await h.database.first('SELECT last_reconciled_at FROM orders')).toEqual({ last_reconciled_at: null })
    } finally { await h.close() }
  })

  it.each(['check', 'unique'])('未知真实 %s 保留原对象与堆栈，认领时间回滚', async (kind) => {
    const h = await setup(backend)
    try {
      await h.database.execute(kind === 'check'
        ? 'CREATE TABLE unrelated(value INTEGER CONSTRAINT reconcile_unknown CHECK(value=1))'
        : 'CREATE TABLE unrelated(value INTEGER UNIQUE)')
      if (kind === 'unique') await h.database.execute('INSERT INTO unrelated VALUES(0)')
      if (h.d1) {
        await h.database.execute('CREATE TRIGGER reconcile_fault AFTER UPDATE ON orders BEGIN INSERT INTO unrelated VALUES(0); END')
      } else {
        await h.database.execute(`CREATE FUNCTION reconcile_fault() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO unrelated VALUES(0); RETURN NEW; END; $$`)
        await h.database.execute('CREATE TRIGGER reconcile_fault AFTER UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION reconcile_fault()')
      }
      const error = await h.store.claim(command).catch((failure: unknown) => failure)
      expect(error).toBeInstanceOf(Error)
      expect(error).toBe(h.error())
      expect(error).toHaveProperty('stack')
      expect(await h.database.first('SELECT last_reconciled_at FROM orders')).toEqual({ last_reconciled_at: null })
    } finally { await h.close() }
  })

})
