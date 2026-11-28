import { describe, expect, it } from 'vitest'
import type { TakedownRecoveryStore } from '../../src/server/takedown-recovery-store'
import type { BusinessBackend } from './business-harness'
import { setupTakedownRecoveryStoreFixture, recoveryEligibleBefore, recoveryNow, recoveryOldAttempt,
  recoveryOperation, type RecoveryOperationSeed } from './takedown-recovery-store-fixture'

type Fixture = Awaited<ReturnType<typeof setupTakedownRecoveryStoreFixture>>
type Snapshot = Fixture['before']
export type RecoveryStoreNative = Pick<Fixture['h'], 'd1' | 'pool'>
export type RecoveryStoreFactory = (native: RecoveryStoreNative) => TakedownRecoveryStore
const eligibleIds = ['null-a', 'null-b', "损坏'计划😀", 'old-prepared', 'same-a', 'same-b']

/** 观测真实prepare/bind/first/all/run及pg.query边界，不改SQL、参数、结果或异常。 */
export function observeRecoveryDriver(native: RecoveryStoreNative) {
  const errors: Array<{ method: string; error: unknown; stack: string | undefined }> = []
  function record(method: string, error: unknown): never {
    errors.push({ method, error, stack: error instanceof Error ? error.stack : undefined })
    throw error
  }
  function observe<T extends object>(target: T): T {
    return new Proxy(target, { get(object, key) {
      const value = Reflect.get(object, key)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const method = String(key)
        try {
          const result = value.apply(object, args)
          if (method === 'prepare' || method === 'bind') return observe(result)
          if (result instanceof Promise) return result.catch((error: unknown) => record(method, error))
          return result
        } catch (error) { return record(method, error) }
      }
    } })
  }
  return { native: { d1: native.d1 ? observe(native.d1) : undefined,
    pool: native.pool ? observe(native.pool) : undefined }, errors }
}

/** 原驱动先观察异常，外层store必须抛同一对象和stack，不能只用外层catch自证。 */
function sameDriverError(error: unknown, observer: ReturnType<typeof observeRecoveryDriver>) {
  expect(observer.errors).toHaveLength(1)
  const original = observer.errors[0]!
  expect(error).toBeInstanceOf(Error)
  expect(error).toBe(original.error)
  expect(error instanceof Error ? error.stack : undefined).toBe(original.stack)
  expect(original.stack).toBeTruthy()
  expect(['prepare', 'bind', 'first', 'all', 'run', 'query']).toContain(original.method)
}

/** 独立允许字段只有本计划attempt；十七表所有其余字段必须保持原值。 */
function expectedAttempt(before: Snapshot, id: string, now: string): Snapshot {
  return { ...before, media_cleanup_operations: before.media_cleanup_operations.map(row =>
    row.id === id ? { ...row, last_attempt_at: now } : row) }
}
async function usingFixture(backend: BusinessBackend, factory: RecoveryStoreFactory,
  run: (f: Fixture, store: TakedownRecoveryStore) => Promise<void>, seeds?: readonly RecoveryOperationSeed[]) {
  const f = await setupTakedownRecoveryStoreFixture(backend, seeds)
  try { await run(f, factory(f.h)) } finally { await f.h.close() }
}

/** 未注册结构合同；后继原生适配stub才提供真实业务red，不在本叶造实现。 */
export function registerTakedownRecoveryStoreContract(backend: BusinessBackend, factory: RecoveryStoreFactory) {
  describe(`${backend}下架恢复存储`, () => {
    it('候选限定kind/status但保留损坏身份，NULL优先再attempt及id，列表零写', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 20 })).toEqual(eligibleIds)
        expect(await f.snapshot()).toEqual(f.before)
      })
    })

    it('同attempt按created先于id排序，NULL之间也先created，不借插入顺序', async () => {
      const old = '2034-01-01T00:00:00.000Z', recent = '2035-01-01T00:00:00.000Z'
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 20 }))
          .toEqual(['null-z', 'null-a', 'attempt-z', 'attempt-a'])
        expect(await f.snapshot()).toEqual(f.before)
      }, [
        { id: 'attempt-a', created_at: recent, last_attempt_at: recoveryOldAttempt },
        { id: 'null-a', created_at: recent }, { id: 'attempt-z', created_at: old, last_attempt_at: recoveryOldAttempt },
        { id: 'null-z', created_at: old },
      ])
    })

    it('可信有界limit取0/1/2/足量，阈值恰等包含而晚1ms排除', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        for (const limit of [0, 1, 2, 6, 20]) {
          expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit })).toEqual(eligibleIds.slice(0, limit))
        }
        expect(await f.snapshot()).toEqual(f.before)
      })
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 20 })).toEqual(['equal'])
        expect(await f.snapshot()).toEqual(f.before)
      }, [{ id: 'after', last_attempt_at: '2035-01-05T00:05:00.001Z' },
        { id: 'equal', last_attempt_at: recoveryEligibleBefore }])
    })

    it('missing/retention/completed/过新及注入形状id认领NULL且全表零写', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        for (const id of ['missing', 'retention-upload', 'retention-output', 'completed', 'recent', "' OR 1=1 --"]) {
          expect(await store.claimAttempt({ id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore })).toBeNull()
          expect(await f.snapshot()).toEqual(f.before)
        }
      })
    })

    for (const id of ['null-a', 'old-prepared', "损坏'计划😀"]) it(`${id}原子认领仅推进attempt，返回完整冻结内容且重建后仍持久`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const operation = f.operations.find(row => row.id === id)!
        expect(await store.claimAttempt({ id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore }))
          .toEqual({ ...operation, last_attempt_at: recoveryNow })
        const expected = expectedAttempt(f.before, id, recoveryNow)
        expect(await f.snapshot()).toEqual(expected)
        const reopened = factory(f.h)
        expect(await reopened.claimAttempt({ id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore })).toBeNull()
        expect(await reopened.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 20 })).toEqual(eligibleIds.filter(row => row !== id))
        expect(await f.snapshot()).toEqual(expected)
        const later = '2035-01-05T00:15:00.000Z'
        expect(await reopened.claimAttempt({ id, now: later, eligibleBefore: recoveryNow }))
          .toEqual({ ...operation, last_attempt_at: later })
        expect(await f.snapshot()).toEqual(expectedAttempt(f.before, id, later))
      })
    })

    it('读过候选后资格可变化，claim必须重核status和attempt而非信任旧列表', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 1 })).toEqual(['null-a'])
        await f.h.database.execute("UPDATE media_cleanup_operations SET status='completed' WHERE id='null-a'")
        const before = await f.snapshot()
        expect(await store.claimAttempt({ id: 'null-a', now: recoveryNow, eligibleBefore: recoveryEligibleBefore })).toBeNull()
        expect(await f.snapshot()).toEqual(before)
        expect(await store.claimAttempt({ id: 'null-b', now: recoveryNow, eligibleBefore: recoveryEligibleBefore })).not.toBeNull()
        const advanced = expectedAttempt(before, 'null-b', recoveryNow)
        expect(await f.snapshot()).toEqual(advanced)
        expect(await factory(f.h).claimAttempt({ id: 'null-b', now: recoveryNow, eligibleBefore: recoveryEligibleBefore })).toBeNull()
        expect(await f.snapshot()).toEqual(advanced)
      })
    })

    it('超过limit的失败未完成计划仍持久轮转，重建factory不重取第一页', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        let expected = f.before
        for (const page of [['null-a', 'null-b'], ["损坏'计划😀", 'old-prepared'], ['same-a', 'same-b']]) {
          expect(await factory(f.h).dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 2 })).toEqual(page)
          for (const id of page) {
            const operation = f.operations.find(row => row.id === id)!
            expect(await store.claimAttempt({ id, now: recoveryNow, eligibleBefore: recoveryEligibleBefore }))
              .toEqual({ ...operation, last_attempt_at: recoveryNow })
            expected = expectedAttempt(expected, id, recoveryNow)
          }
          // 认领后模拟尚未执行/失败：不完成、不删媒体，只验证持久attempt让后续计划前进。
          expect(await f.snapshot()).toEqual(expected)
        }
        expect(await factory(f.h).dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 2 })).toEqual([])
      })
    })

    for (const method of ['dueIds', 'claimAttempt'] as const) it(`${method}表真实不可用原driver错误/stack不降级，恢复后连接可用`, async () => {
      await usingFixture(backend, factory, async f => {
        const observer = observeRecoveryDriver(f.h), store = factory(observer.native)
        await f.h.database.execute('ALTER TABLE media_cleanup_operations RENAME TO recovery_operations_unavailable')
        try {
          const error: unknown = await (method === 'dueIds'
            ? store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 2 })
            : store.claimAttempt({ id: 'null-a', now: recoveryNow, eligibleBefore: recoveryEligibleBefore }))
            .catch((error: unknown) => error)
          sameDriverError(error, observer)
        } finally {
          await f.h.database.execute('ALTER TABLE recovery_operations_unavailable RENAME TO media_cleanup_operations')
        }
        expect(await f.snapshot()).toEqual(f.before)
        expect(await store.dueIds({ eligibleBefore: recoveryEligibleBefore, limit: 2 })).toEqual(['null-a', 'null-b'])
        expect(await f.snapshot()).toEqual(f.before)
      })
    })

    it('认领真实尾CHECK原错不推进attempt、不改业务表，解除后同连接可认领', async () => {
      await usingFixture(backend, factory, async f => {
        await f.installAttemptFailure()
        const observer = observeRecoveryDriver(f.h), store = factory(observer.native)
        const error: unknown = await store.claimAttempt({ id: 'null-a', now: recoveryNow, eligibleBefore: recoveryEligibleBefore })
          .catch((error: unknown) => error)
        sameDriverError(error, observer)
        expect(String(error)).toContain('recovery_attempt_check')
        expect(await f.snapshot()).toEqual(f.before)
        await f.recoverAttemptFailure()
        const operation = recoveryOperation({ id: 'null-a' })
        expect(await store.claimAttempt({ id: 'null-a', now: recoveryNow, eligibleBefore: recoveryEligibleBefore }))
          .toEqual({ ...operation, last_attempt_at: recoveryNow })
        expect(await f.snapshot()).toEqual(expectedAttempt(f.before, 'null-a', recoveryNow))
      })
    })
  })
}
