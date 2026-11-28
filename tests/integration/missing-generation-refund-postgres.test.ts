import { expect, it } from 'vitest'
import type { Pool } from 'pg'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createBusinessHarness } from './business-harness'
import { missingRefundCommand, registerMissingRefundContract } from './missing-generation-refund-contract'

/** 只观察真实专用连接、驱动异常和释放；不改SQL、结果或原始异常。 */
function observedStore(pool: Pool, observe?: (error: unknown) => void) {
  let connections = 0, releases = 0
  const observed = new Proxy(pool, { get(target, key) {
    if (key === 'connect') return async () => {
      connections++
      const client = await target.connect()
      return new Proxy(client, { get(connection, property) {
        const value = Reflect.get(connection, property)
        if (property === 'release') return (...args: unknown[]) => {
          releases++
          return Reflect.apply(value, connection, args)
        }
        if (property === 'query') return async (...args: unknown[]) => {
          try { return await Reflect.apply(value, connection, args) } catch (error) { observe?.(error); throw error }
        }
        return typeof value === 'function' ? value.bind(connection) : value
      } })
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const store = createPostgresGenerationFailureStore(observed)
  return {
    async assertMissingRefund(command: typeof missingRefundCommand) {
      const before = { connections, releases }
      try { await store.assertMissingRefund(command) } finally {
        // 每次成功、业务拒绝和真实驱动故障都必须释放唯一专用连接。
        expect(connections - before.connections).toBe(1)
        expect(releases - before.releases).toBe(1)
      }
    },
  }
}

registerMissingRefundContract('postgres', (h, observe) => observedStore(h.pool!, observe))

it('缺失账户明确拒绝且释放连接，不把它解释为注销或零费退款', async () => {
  const h = await createBusinessHarness('postgres')
  try {
    await expect(observedStore(h.pool!).assertMissingRefund(missingRefundCommand)).rejects.toThrow('Generation refund account is missing')
    expect((await h.pool!.query('SELECT * FROM users')).rows).toEqual([])
    expect((await h.pool!.query('SELECT * FROM credit_ledger')).rows).toEqual([])
  } finally { await h.close() }
})
