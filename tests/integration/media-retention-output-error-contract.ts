import { describe, expect, it } from 'vitest'
import type { BusinessBackend } from './business-harness'
import type { RetentionOutputFactory, RetentionOutputNative } from './media-retention-output-contract'
import { setupMediaRetentionOutputFixture } from './media-retention-output-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputFixture>>
const operationDamage: Array<[string, string | null]> = [
  ['kind', 'takedown'], ['source_id', null], ['source_id', 'wrong-generation'],
  ['source_user_id', null], ['source_user_id', 'other'],
  ['source_r2_key', null], ['source_r2_key', 'outputs/wrong'], ['source_upload_id', null],
  ['sha256', 'unexpected-hash'], ['source_upload_expired_at', '2035-01-01T00:00:00.000Z'],
  ['report_id', 'unexpected-report'], ['action', 'remove'], ['admin_id', 'unexpected-admin'],
  ['resolution_note', 'unexpected-note'], ['status', 'reserved'], ['prepared_at', null],
]
const targetDamage: Array<[string, string | number | null]> = [
  ['kind', 'upload'], ['target_id', 'wrong-generation'], ['user_id', 'other'],
  ['r2_key', 'outputs/wrong'], ['r2_key', null], ['captured_live', null],
  ['captured_live', 0], ['refund_required', 1], ['notify_owner', 1],
]

/** 真实首次认领提供持久起点；完整预期始终来自已知种子，而非实际返回字段。 */
async function usingPrepared(backend: BusinessBackend, factory: RetentionOutputFactory,
  run: (f: Fixture) => Promise<void>) {
  const f = await setupMediaRetentionOutputFixture(backend)
  try {
    expect(await factory(f.h).claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
    await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
    await run(f)
  } finally { await f.h.close() }
}

/** 字段均来自本文件固定损坏表；先让种子SQL成功，再验证应用拒绝且全表零写。 */
async function damageField(f: Fixture, table: 'media_cleanup_operations' | 'media_cleanup_targets',
  field: string, value: string | number | null) {
  const p = (i: number) => f.h.d1 ? '?' : `$${i}`
  await f.h.database.execute(`UPDATE ${table} SET ${field}=${p(1)} WHERE ${table === 'media_cleanup_operations' ? 'id' : 'operation_id'}=${p(2)}`,
    [value, f.plan.operation.id])
  return { ...f.expectedClaim, [table]: f.expectedClaim[table].map(row => ({ ...row, [field]: value })) }
}

/** 不读取当前来源重授资格；新工厂必须拒绝损坏持久计划，不能降级为ineligible。 */
async function rejectsUnchanged(f: Fixture, factory: RetentionOutputFactory, expected: RetentionRaceSnapshot) {
  await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
  await expect(factory(f.h).claimOutput({ ...f.command, now: '2036-01-01T00:00:00.000Z',
    eligibleBefore: '2000-01-01T00:00:00.000Z' })).rejects.toBeInstanceOf(Error)
  await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
}

/** 透明观测原生batch或专用client.query；不改SQL、参数、结果和原错误对象。 */
function observeDriver(native: RetentionOutputNative) {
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
          if (result instanceof Promise) return result.then(value => method === 'connect' ? observe(value) : value)
            .catch((error: unknown) => record(method, error))
          return result
        } catch (error) { return record(method, error) }
      }
    } })
  }
  return { native: { d1: native.d1 ? observe(native.d1) : undefined,
    pool: native.pool ? observe(native.pool) : undefined }, errors }
}

/** 末尾来源过期UPDATE才触发真实CHECK，证明新增计划与目标随事务完整回滚。 */
async function installExpiryFailure(f: Fixture) {
  await f.h.database.execute(`CREATE TABLE retention_output_expiry_guard(
    ok INTEGER CONSTRAINT retention_output_expiry_check CHECK(ok=1))`)
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER retention_output_expiry_guard AFTER UPDATE OF expired_at ON generations
      WHEN NEW.id='source' AND NEW.expired_at IS NOT OLD.expired_at
      BEGIN INSERT INTO retention_output_expiry_guard VALUES(0); END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION retention_output_expiry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='source' AND NEW.expired_at IS DISTINCT FROM OLD.expired_at THEN
      INSERT INTO retention_output_expiry_guard VALUES(0); END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER retention_output_expiry_guard AFTER UPDATE OF expired_at ON generations
      FOR EACH ROW EXECUTE FUNCTION retention_output_expiry_guard()`)
  }
}

/** 只注册结构合同，实际驱动错误与业务红绿必须由后继真实两库工厂证明。 */
export function registerMediaRetentionOutputErrorContract(backend: BusinessBackend, factory: RetentionOutputFactory) {
  describe(`${backend}成片认领损坏计划与原生回滚`, () => {
    for (const [field, value] of operationDamage) it(`持久operation损坏：${field}=${String(value)}`, async () => {
      await usingPrepared(backend, factory, async f => {
        const expected = await damageField(f, 'media_cleanup_operations', field, value)
        await rejectsUnchanged(f, factory, expected)
      })
    })

    for (const [field, value] of targetDamage) it(`持久target损坏：${field}=${String(value)}`, async () => {
      await usingPrepared(backend, factory, async f => {
        const expected = await damageField(f, 'media_cleanup_targets', field, value)
        await rejectsUnchanged(f, factory, expected)
      })
    })

    it('缺少target不得重新从来源补造目标', async () => {
      await usingPrepared(backend, factory, async f => {
        await f.h.database.execute("DELETE FROM media_cleanup_targets WHERE operation_id='retention_output:source'")
        await rejectsUnchanged(f, factory, { ...f.expectedClaim, media_cleanup_targets: [] })
      })
    })

    it('额外target不能扩大物理责任', async () => {
      await usingPrepared(backend, factory, async f => {
        await f.h.database.execute(`INSERT INTO media_cleanup_targets
          (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
          VALUES ('retention_output:source','generation','other-source','other','outputs/other',NULL,0,0,1)`)
        const extra = { operation_id: 'retention_output:source', kind: 'generation', target_id: 'other-source',
          user_id: 'other', r2_key: 'outputs/other', poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1 }
        await rejectsUnchanged(f, factory, { ...f.expectedClaim,
          media_cleanup_targets: [...f.expectedClaim.media_cleanup_targets, extra] })
      })
    })

    for (const broken of [false, true]) it(`completed历史${broken ? '损坏target仍拒绝' : '合法只读重放'}`, async () => {
      await usingPrepared(backend, factory, async f => {
        // 明确历史种子，仅验证重放；不代表finish或物理删除已经执行。
        const completedAt = '2035-02-11T00:00:00.000Z'
        await f.h.database.execute(`UPDATE media_cleanup_operations SET status='completed',
          completed_at='2035-02-11T00:00:00.000Z' WHERE id='retention_output:source'`)
        const operation = { ...f.plan.operation, status: 'completed' as const, completed_at: completedAt }
        let expected: RetentionRaceSnapshot = { ...f.expectedClaim, media_cleanup_operations: [operation] }
        if (broken) {
          await f.h.database.execute("UPDATE media_cleanup_targets SET captured_live=NULL WHERE operation_id='retention_output:source'")
          expected = { ...expected, media_cleanup_targets: expected.media_cleanup_targets.map(row => ({ ...row, captured_live: null })) }
          await rejectsUnchanged(f, factory, expected)
        } else {
          await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
          expect(await factory(f.h).claimOutput({ ...f.command, now: '2036-01-01T00:00:00.000Z' }))
            .toEqual({ kind: 'existing', operation, targets: f.plan.targets })
          await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
        }
      })
    })

    it('尾CHECK保原driver Error及stack，全表回滚后新工厂可再认领', async () => {
      const f = await setupMediaRetentionOutputFixture(backend)
      try {
        await installExpiryFailure(f)
        const observed = observeDriver(f.h)
        const error: unknown = await factory(observed.native).claimOutput(f.command).catch((error: unknown) => error)
        expect(observed.errors).toHaveLength(1)
        const original = observed.errors[0]!
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original.error)
        expect(error instanceof Error ? error.stack : undefined).toBe(original.stack)
        expect(original.stack).toBeTruthy()
        expect(original.method).toBe(f.h.d1 ? 'batch' : 'query')
        expect(String(error)).toContain('retention_output_expiry_check')
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
        await f.h.database.execute(`DROP TRIGGER retention_output_expiry_guard${f.h.d1 ? '' : ' ON generations'}`)
        expect(await factory(f.h).claimOutput(f.command)).toEqual({ kind: 'prepared', ...f.plan })
        await assertRetentionRaceSnapshot(f, f.expectedClaim, Object.values(f.keys))
      } finally { await f.h.close() }
    })
  })
}
