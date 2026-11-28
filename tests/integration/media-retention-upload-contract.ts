import { describe, expect, it } from 'vitest'
import type { MediaRetentionUploadStore } from '../../src/server/media-retention-store'
import type { MediaCleanupOperationRow, MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionFixture, type RetentionFixtureMode } from './media-retention-fixture'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionFixture>>
type Snapshot = Fixture['before']
export type RetentionUploadNative = Pick<Fixture['h'], 'd1' | 'pool'>
export type RetentionUploadFactory = (native: RetentionUploadNative) => MediaRetentionUploadStore
interface Source { id: string; key: string; hash: string | null }

/** 全字段期望只取预先已知来源，不读取实际认领返回拼装正确答案。 */
function expectedClaim(f: Fixture, source: Source) {
  const operation: MediaCleanupOperationRow = {
    id: `retention_upload:${source.id}`, kind: 'retention_upload', status: 'prepared',
    created_at: f.now, prepared_at: f.now, completed_at: null, last_attempt_at: null,
    source_id: null, report_id: null, action: null, admin_id: null, resolution_note: null,
    source_upload_id: source.id, source_user_id: 'owner', source_r2_key: source.key,
    source_sha256: source.hash, source_upload_expired_at: null, sha256: null,
  }
  const target: MediaCleanupTargetRow = {
    operation_id: operation.id, kind: 'upload', target_id: source.id, user_id: 'owner',
    r2_key: source.key, poster_key: null, refund_required: 0, notify_owner: 0, captured_live: 1,
  }
  return { operation, targets: [target] }
}

/** 独立允许字段仅来源过期时间及新增冻结计划/目标，其余十七表逐字段保留。 */
function expectedSnapshot(before: Snapshot, claim: ReturnType<typeof expectedClaim>): Snapshot {
  return { ...before,
    uploads: before.uploads.map(row => row.id === claim.operation.source_upload_id
      ? { ...row, expired_at: claim.operation.created_at } : row),
    media_cleanup_operations: [...before.media_cleanup_operations, { ...claim.operation }],
    media_cleanup_targets: [...before.media_cleanup_targets, ...claim.targets.map(target => ({ ...target }))],
  }
}

/** 每例独占真实库；不提供未来认领实现或替代驱动结果。 */
async function usingFixture(backend: BusinessBackend, factory: RetentionUploadFactory,
  run: (f: Fixture, store: MediaRetentionUploadStore) => Promise<void>, mode: RetentionFixtureMode = 'succeeded') {
  const f = await setupMediaRetentionFixture(backend, mode)
  try { await run(f, factory(f.h)) } finally { await f.h.close() }
}

/** 观测D1 batch及事务所用真实PG client.query；只绑定原方法，不改SQL/参数/结果。 */
function observeDriver(native: RetentionUploadNative) {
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

/** 尾部真实CHECK仅在本上传新过期时失败，用原生事务证明整批回滚。 */
async function installExpiryFailure(f: Fixture) {
  await f.h.database.execute('CREATE TABLE retention_expiry_guard(ok INTEGER CONSTRAINT retention_expiry_check CHECK(ok=1))')
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER retention_expiry_guard AFTER UPDATE OF expired_at ON uploads
      WHEN NEW.id='upload' AND NEW.expired_at IS NOT OLD.expired_at
      BEGIN INSERT INTO retention_expiry_guard VALUES(0); END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION retention_expiry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='upload' AND NEW.expired_at IS DISTINCT FROM OLD.expired_at THEN
      INSERT INTO retention_expiry_guard VALUES(0); END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER retention_expiry_guard AFTER UPDATE OF expired_at ON uploads
      FOR EACH ROW EXECUTE FUNCTION retention_expiry_guard()`)
  }
}

/** 只注册结构合同；业务red/green必须由后继真实原生工厂执行，本叶不注册实现。 */
export function registerMediaRetentionUploadContract(backend: BusinessBackend, factory: RetentionUploadFactory) {
  describe(`${backend}上传保留期原子认领`, () => {
    for (const kind of ['ready', 'pending'] as const) it(`旧${kind}原子prepared及完整目标，只标来源过期`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const source = kind === 'ready' ? { id: f.ids.upload, key: f.keys.upload, hash: null }
          : { id: f.ids.pending, key: f.keys.pending, hash: 'pending-hash' }
        const claim = expectedClaim(f, source), objects = [...f.present].sort()
        expect(await store.claimUpload({ uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        expect(await f.snapshot()).toEqual(expectedSnapshot(f.before, claim))
        expect([...f.present].sort()).toEqual(objects)
      })
    })

    for (const id of ['boundary', 'recent', 'expired', 'missing']) it(`${id}不合格且全表零写`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const objects = [...f.present].sort()
        expect(await store.claimUpload({ uploadId: id, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'ineligible' })
        expect(await f.snapshot()).toEqual(f.before)
        expect([...f.present].sort()).toEqual(objects)
      })
    })

    for (const status of ['queued', 'processing']) it(`${status}引用保护原图，不凭旧候选清理`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        if (status === 'processing') await f.h.database.execute("UPDATE generations SET status='processing' WHERE id='source'")
        const before = await f.snapshot(), objects = [...f.present].sort()
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'ineligible' })
        expect(await f.snapshot()).toEqual(before)
        expect([...f.present].sort()).toEqual(objects)
      }, 'queued')
    })

    it('重建工厂且改变now/cutoff仍返回首次冻结计划，不重复新增或改时间', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: null })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        expect(await factory(f.h).claimUpload({ uploadId: f.ids.upload,
          eligibleBefore: '2000-01-01T00:00:00.000Z', now: '2036-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', ...claim })
        expect(await f.snapshot()).toEqual(expectedSnapshot(f.before, claim))
      })
    })

    it('真实删除来源后优先读取持久计划及目标，不重新判断缺行资格', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: null })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        await f.h.database.execute("DELETE FROM uploads WHERE id='upload'")
        const expected = expectedSnapshot(f.before, claim)
        expected.uploads = expected.uploads.filter(row => row.id !== 'upload')
        expect(await factory(f.h).claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'existing', ...claim })
        expect(await f.snapshot()).toEqual(expected)
      })
    })

    it('显式completed历史重放只读，不冒充物理删除或真实finish已通过', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: null })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        await f.h.database.execute("UPDATE media_cleanup_operations SET status='completed',completed_at='2035-02-11' WHERE id='retention_upload:upload'")
        const operation = { ...claim.operation, status: 'completed' as const, completed_at: '2035-02-11' }
        const expected = expectedSnapshot(f.before, claim)
        expected.media_cleanup_operations = [operation]
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'existing', operation, targets: claim.targets })
        expect(await f.snapshot()).toEqual(expected)
      })
    })

    it('真实Unicode引号冒号source ID绑定后推导稳定ID，不用对象key冒充来源', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const source = { id: "旧:源'😀", key: 'uploads/owner/unicode-source', hash: null }
        const p = (index: number) => f.h.d1 ? '?' : `$${index}`
        await f.h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
          VALUES (${p(1)},'owner',${p(2)},'image/png',3,'2035-01-01T00:00:00.000Z')`, [source.id, source.key])
        const before = await f.snapshot(), claim = expectedClaim(f, source)
        expect(await store.claimUpload({ uploadId: source.id, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        expect(await f.snapshot()).toEqual(expectedSnapshot(before, claim))
      })
    })

    it('不按相同hash扩大到另一账户或来源，原hash仅存来源快照', async () => {
      await usingFixture(backend, factory, async (f, store) => {
        await f.h.database.execute("UPDATE uploads SET sha256='same-hash' WHERE id IN ('upload','other-upload')")
        const before = await f.snapshot()
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: 'same-hash' })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        expect(await f.snapshot()).toEqual(expectedSnapshot(before, claim))
      })
    })

    it('真实尾CHECK原driver错误及stack不变，全部回滚，解除后可重试', async () => {
      await usingFixture(backend, factory, async f => {
        await installExpiryFailure(f)
        const observed = observeDriver(f.h), store = factory(observed.native)
        const error: unknown = await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now })
          .catch((error: unknown) => error)
        expect(observed.errors).toHaveLength(1)
        const original = observed.errors[0]!
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(original.error)
        expect(error instanceof Error ? error.stack : undefined).toBe(original.stack)
        expect(original.stack).toBeTruthy()
        expect(original.method).toBe(f.h.d1 ? 'batch' : 'query')
        expect(String(error)).toContain('retention_expiry_check')
        expect(await f.snapshot()).toEqual(f.before)
        await f.h.database.execute(`DROP TRIGGER retention_expiry_guard${f.h.d1 ? '' : ' ON uploads'}`)
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: null })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        expect(await f.snapshot()).toEqual(expectedSnapshot(f.before, claim))
      })
    })

    for (const field of ['kind', 'source', 'target']) it(`${field}持久碰撞明确异常，不能覆盖或降级不合格`, async () => {
      await usingFixture(backend, factory, async (f, store) => {
        const claim = expectedClaim(f, { id: f.ids.upload, key: f.keys.upload, hash: null })
        expect(await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }))
          .toEqual({ kind: 'prepared', ...claim })
        // 仅构造显式异常历史，不声称合法writer会修改冻结身份或目标。
        if (field === 'kind') await f.h.database.execute("UPDATE media_cleanup_operations SET kind='retention_output'")
        else if (field === 'source') await f.h.database.execute("UPDATE media_cleanup_operations SET source_upload_id='other-upload'")
        else await f.h.database.execute("UPDATE media_cleanup_targets SET r2_key='uploads/unexpected'")
        const before = await f.snapshot()
        await expect(store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now })).rejects.toThrow()
        expect(await f.snapshot()).toEqual(before)
      })
    })
  })
}
