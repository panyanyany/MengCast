import { describe, expect, it } from 'vitest'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionInheritanceFixture, expectedRetentionInheritedTargets } from './media-retention-inheritance-fixture'
import { expectedRetentionCapture, type RetentionInheritanceFactory, type RetentionInheritanceNative } from './media-retention-inheritance-contract'
import { assertRetentionRaceSnapshot, expectedRetentionClaim, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionInheritanceFixture>>
const operationDamage: Array<[string, string | null]> = [
  ['source_upload_id', null], ['source_user_id', null], ['source_r2_key', null],
  ['source_id', 'unexpected-source'], ['sha256', 'unexpected-hash'], ['report_id', 'unexpected-report'],
  ['action', 'remove'], ['admin_id', 'unexpected-admin'], ['resolution_note', 'unexpected-note'],
  ['source_upload_expired_at', '2035-01-01T00:00:00.000Z'], ['prepared_at', null],
]
const targetDamage: Array<[string, string | number | null]> = [
  ['kind', 'generation'], ['target_id', 'wrong-upload'], ['user_id', 'other'], ['r2_key', 'wrong-key'],
  ['poster_key', 'unexpected-poster'], ['refund_required', 1], ['notify_owner', 1],
  ['captured_live', 0], ['captured_live', null],
]

/** 损坏后再取得基线；未知错误必须明确拒绝，十七表、三账及受控对象集合全部零写。 */
async function rejectsUnchanged(f: Fixture, factory: RetentionInheritanceFactory, keys = Object.values(f.keys)) {
  const before = await f.snapshot()
  await expect(factory(f.h).captureReport(f.captureCommand)).rejects.toBeInstanceOf(Error)
  await assertRetentionRaceSnapshot(f, before, keys)
}

/** 只代理原生prepare/bind/batch及PG client.query，保SQL、参数、结果和错误对象身份。 */
function observeDriver(native: RetentionInheritanceNative) {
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

/** B阶段推进才触发真实约束；不拦donor、不替代领域方法，也不构造假数据库错误。 */
async function installTailFailure(f: Fixture, kind: 'check' | 'unique') {
  await f.h.database.execute(`CREATE TABLE retention_inheritance_tail(
    ok INTEGER CONSTRAINT retention_inheritance_tail_check CHECK(ok=1),
    marker TEXT CONSTRAINT retention_inheritance_tail_unique UNIQUE)`)
  if (kind === 'unique') await f.h.database.execute("INSERT INTO retention_inheritance_tail VALUES(1,'duplicate')")
  const insert = `INSERT INTO retention_inheritance_tail VALUES(${kind === 'check' ? 0 : 1},'duplicate');`
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER retention_inheritance_tail AFTER UPDATE ON media_cleanup_operations
      WHEN NEW.id='report:retention-inheritance' AND NEW.status='prepared' BEGIN ${insert} END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION retention_inheritance_tail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='report:retention-inheritance' AND NEW.status='prepared' THEN ${insert} END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER retention_inheritance_tail AFTER UPDATE ON media_cleanup_operations
      FOR EACH ROW EXECUTE FUNCTION retention_inheritance_tail()`)
  }
}

/** 本叶仅结构声明，真实两库后继注册才执行；不提供fake factory或声称业务已绿。 */
export function registerMediaRetentionInheritanceErrorContract(backend: BusinessBackend, factory: RetentionInheritanceFactory) {
  describe(`${backend}上传到期目标继承失败合同`, () => {
    for (const [field, value] of operationDamage) it(`相关canonical donor操作损坏：${field}=${String(value)}`, async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend)
      try {
        // canonical ID及原target始终关联本report；不能过滤坏字段后静默漏掉责任。
        const marker = f.h.d1 ? '?' : '$1', idMarker = f.h.d1 ? '?' : '$2'
        await f.h.database.execute(`UPDATE media_cleanup_operations SET ${field}=${marker} WHERE id=${idMarker}`,
          [value, f.donor.operation.id])
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    it('namespace内ID与source不一致，合法FK迁移后仍须拒绝整计划', async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend)
      try {
        // 明确异常历史：插入错ID计划后移目标，保持FK有效，不冒称合法writer会重命名。
        const row = { ...f.donor.operation, id: 'retention_upload:wrong-source' }
        const columns = Object.keys(row), markers = columns.map((_, i) => f.h.d1 ? '?' : `$${i + 1}`)
        await f.h.database.execute(`INSERT INTO media_cleanup_operations(${columns.join(',')}) VALUES(${markers.join(',')})`, Object.values(row))
        await f.h.database.execute(`UPDATE media_cleanup_targets SET operation_id=${f.h.d1 ? '?' : '$1'}
          WHERE operation_id=${f.h.d1 ? '?' : '$2'}`, [row.id, f.donor.operation.id])
        await f.h.database.execute(`DELETE FROM media_cleanup_operations WHERE id=${f.h.d1 ? '?' : '$1'}`, [f.donor.operation.id])
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const [field, value] of targetDamage) it(`相关donor目标损坏：${field}=${String(value)}`, async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend)
      try {
        await f.h.database.execute(`UPDATE media_cleanup_targets SET ${field}=${f.h.d1 ? '?' : '$1'}
          WHERE operation_id=${f.h.d1 ? '?' : '$2'}`, [value, f.donor.operation.id])
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const mode of ['missing', 'multiple'] as const) it(`相关donor必须恰好一个目标：${mode}`, async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend)
      try {
        if (mode === 'missing') {
          await f.h.database.execute(`DELETE FROM media_cleanup_targets WHERE operation_id=${f.h.d1 ? '?' : '$1'}`, [f.donor.operation.id])
        } else {
          const target = { ...f.donor.targets[0], target_id: 'extra-invalid-target' }
          const columns = Object.keys(target), markers = columns.map((_, i) => f.h.d1 ? '?' : `$${i + 1}`)
          await f.h.database.execute(`INSERT INTO media_cleanup_targets(${columns.join(',')}) VALUES(${markers.join(',')})`, Object.values(target))
        }
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const [field, value] of [['expired_at', null], ['user_id', 'other'], ['r2_key', 'changed-key']] as const) {
      it(`仍存借来upload资格冲突：${field}`, async () => {
        const f = await setupMediaRetentionInheritanceFixture(backend)
        try {
          await f.h.database.execute(`UPDATE uploads SET ${field}=${f.h.d1 ? '?' : '$1'} WHERE id=${f.h.d1 ? '?' : '$2'}`,
            [value, f.source.id])
          await rejectsUnchanged(f, factory)
        } finally { await f.h.close() }
      })
    }

    it('同hash跨owner donor当前hash冲突不能被主来源hashguard替代', async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend, 'shared-hash')
      try {
        const source = { id: 'hash-conflict-upload', userId: f.ids.otherOwner, key: 'uploads/other/hash-conflict', hash: 'shared-hash' }
        expect(await f.native.upload.reserve({ id: source.id, userId: source.userId, r2Key: source.key,
          sha256: source.hash, contentType: 'image/png', sizeBytes: 3, createdAt: '2035-01-01T00:00:00.000Z' })).toBe('reserved')
        f.present.add(source.key)
        const donor = expectedRetentionClaim(source, f.now)
        expect(await f.native.retention.claimUpload({ uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...donor })
        const seeded: RetentionRaceSnapshot = { ...f.expectedBefore, uploads: [...f.expectedBefore.uploads, {
          id: source.id, user_id: source.userId, r2_key: source.key, sha256: source.hash,
          content_type: 'image/png', size_bytes: 3, created_at: '2035-01-01T00:00:00.000Z', expired_at: null, write_state: 'pending',
        }] }
        const expected = withRetentionClaim(seeded, donor), keys = [...Object.values(f.keys), source.key]
        await assertRetentionRaceSnapshot(f, expected, keys)
        // 只破坏额外来源的hash；主来源保持shared-hash，使新donor资格校验必须实际参与。
        await f.h.database.execute(`UPDATE uploads SET sha256='changed-hash' WHERE id=${f.h.d1 ? '?' : '$1'}`, [source.id])
        await rejectsUnchanged(f, factory, keys)
      } finally { await f.h.close() }
    })

    for (const kind of ['check', 'unique'] as const) it(`真实尾${kind}保driver原对象/stack且全退，解除后可恢复`, async () => {
      const f = await setupMediaRetentionInheritanceFixture(backend, 'tail-hash')
      try {
        await installTailFailure(f, kind)
        const observed = observeDriver(f.h), before = await f.snapshot()
        const error: unknown = await factory(observed.native).captureReport(f.captureCommand).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(observed.errors).toHaveLength(1)
        expect(observed.errors[0].method).toBe(f.h.d1 ? 'batch' : 'query')
        expect(error).toBe(observed.errors[0].error)
        if (!(error instanceof Error)) throw new Error('Expected native inheritance tail Error')
        expect(error.stack).toBe(observed.errors[0].stack)
        expect(error.stack).toBeTruthy()
        const constraint = kind === 'check' ? 'retention_inheritance_tail_check'
          : f.h.d1 ? 'retention_inheritance_tail.marker' : 'retention_inheritance_tail_unique'
        expect(error.message).toContain(constraint)
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        await f.h.database.execute(`DROP TRIGGER retention_inheritance_tail${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
        const targets = expectedRetentionInheritedTargets(f.source.key)
        expect(await factory(f.h).captureReport(f.captureCommand)).toEqual({ kind: 'prepared',
          operation: { ...f.operation, status: 'prepared', prepared_at: f.captureNow }, targets })
        await assertRetentionRaceSnapshot(f, expectedRetentionCapture(f, before, targets), Object.values(f.keys))
      } finally { await f.h.close() }
    })
  })
}
