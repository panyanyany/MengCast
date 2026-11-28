import { expect, it } from 'vitest'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

async function snapshot(h: Awaited<ReturnType<typeof setupInitialSubmission>>) {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}

const command = { generationId: 'generation', code: 'failed', message: 'Provider failed', now: '2036-01-01T00:00:00.000Z', expectedRequestId: 'current' }
/** 观察真实驱动边界，不替换查询结果、事务或退款实现。 */
function observer() {
  const errors: { error: unknown; stack: string | undefined }[] = []
  let beforeBatch: (() => Promise<void>) | undefined
  function observe<T extends object>(target: T): T {
    return new Proxy(target, { get(object, key) {
      const value = Reflect.get(object, key)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const invoke = async () => {
          if (key === 'batch') { const hook = beforeBatch; beforeBatch = undefined; await hook?.() }
          try {
            const result = await value.apply(object, args)
            return key === 'connect' ? observe(result) : result
          } catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
        }
        // prepare/bind必须保持同步，不能改变D1接口。
        if (key === 'prepare' || key === 'bind') return observe(value.apply(object, args))
        return invoke()
      }
    } })
  }
  return { observe, errors, beforeBatch(hook: () => Promise<void>) { beforeBatch = hook } }
}
for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}旧request零退款，当前request原路退款一次，旧caller保兼容`, async () => {
    const h = await setupInitialSubmission(backend, false)
    try {
      await h.database.execute("UPDATE generations SET status='processing',provider_request_id='current' WHERE id='generation'")
      const watch = observer(), store = h.d1 ? createD1GenerationFailureStore(watch.observe(h.d1)) : createPostgresGenerationFailureStore(watch.observe(h.pool!))
      const before = await snapshot(h)
      expect(await store.fail({ ...command, expectedRequestId: 'stale' })).toBe(false)
      expect(await snapshot(h)).toEqual(before)
      await expect(store.fail({ ...command, expectedRequestId: '' })).rejects.toThrow('Invalid expected generation request')
      expect(await snapshot(h)).toEqual(before)
      expect(await store.fail(command)).toBe(true)
      expect(await h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      expect(await store.fail(command)).toBe(false)
      expect(await store.fail({ generationId: command.generationId, code: command.code, message: command.message, now: command.now })).toBe(false)
    } finally { await h.close() }
  })
  it(`${backend}真实尾部故障原异常及stack保留，18表整体回滚`, async () => {
    const h = await setupInitialSubmission(backend, false)
    try {
      await h.database.execute("UPDATE generations SET provider_request_id='current' WHERE id='generation'")
      if (h.d1) await h.database.execute(`CREATE TRIGGER request_tail BEFORE UPDATE OF credits ON users
        BEGIN SELECT RAISE(ABORT,'request_tail_failure'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION request_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          RAISE EXCEPTION 'request_tail_failure'; END $$`)
        await h.database.execute('CREATE TRIGGER request_tail BEFORE UPDATE OF credits ON users FOR EACH ROW EXECUTE FUNCTION request_tail()')
      }
      const watch = observer(), store = h.d1 ? createD1GenerationFailureStore(watch.observe(h.d1)) : createPostgresGenerationFailureStore(watch.observe(h.pool!))
      const before = await snapshot(h)
      const failure: unknown = await store.fail(command).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).toContain('request_tail_failure')
      const original = watch.errors.find(entry => entry.error === failure)
      expect(original).toBeDefined()
      expect(failure instanceof Error ? failure.stack : undefined).toBe(original?.stack)
      expect(original?.stack).toBeTruthy()
      expect(failure).toHaveProperty('stack', expect.any(String))
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })
}
it('D1预读后的request变化由真实batch guard拒绝而非误退款', async () => {
  const h = await setupInitialSubmission('d1', false)
  try {
    await h.database.execute("UPDATE generations SET provider_request_id='current' WHERE id='generation'")
    const watch = observer(), store = createD1GenerationFailureStore(watch.observe(h.d1!))
    let changed: Awaited<ReturnType<typeof snapshot>> | undefined
    watch.beforeBatch(async () => {
      await h.database.execute("UPDATE generations SET provider_request_id='new-request' WHERE id='generation'")
      changed = await snapshot(h)
    })
    expect(await store.fail(command)).toBe(false)
    expect(watch.errors.some(entry => String(entry.error).includes('generation_failure_snapshot_guard'))).toBe(true)
    expect(await snapshot(h)).toEqual(changed)
  } finally { await h.close() }
})
