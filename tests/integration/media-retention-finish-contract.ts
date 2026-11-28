import { describe, expect, it } from 'vitest'
import type { MediaRetentionFinishStore } from '../../src/server/media-retention-finish-store'
import { createD1MediaRetentionUploadStore } from '../../src/server/platform/database/d1-media-retention-upload-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { createD1MediaRetentionOutputStore } from '../../src/server/platform/database/d1-media-retention-output-store'
import { createPostgresMediaRetentionOutputStore } from '../../src/server/platform/database/postgres-media-retention-output-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputFixture } from './media-retention-output-fixture'
import { assertRetentionRaceSnapshot, expectedRetentionClaim, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputFixture>>
export type RetentionFinishNative = Pick<Fixture['h'], 'd1' | 'pool'>
export type RetentionFinishFactory = (native: RetentionFinishNative) => MediaRetentionFinishStore
type Kind = 'upload' | 'output'
type Plan = Fixture['plan']
type Prepared = Fixture & { plan: Plan; prepared: RetentionRaceSnapshot; kind: Kind }
const now = '2035-02-12T00:00:00.000Z'

/** 两类均复用真实账务与实际claim，独立期望不从claim返回回填业务字段。 */
async function usingPrepared(backend: BusinessBackend, kind: Kind, run: (f: Prepared) => Promise<void>) {
  const f = await setupMediaRetentionOutputFixture(backend, 'known-hash')
  try {
    const plan = kind === 'output' ? f.plan : expectedRetentionClaim({ id: f.ids.upload,
      userId: f.ids.owner, key: f.keys.upload, hash: 'known-hash' }, f.now)
    const store = kind === 'output'
      ? (f.h.d1 ? createD1MediaRetentionOutputStore(f.h.d1) : createPostgresMediaRetentionOutputStore(f.h.pool!))
      : (f.h.d1 ? createD1MediaRetentionUploadStore(f.h.d1) : createPostgresMediaRetentionUploadStore(f.h.pool!))
    const result = 'claimOutput' in store ? await store.claimOutput(f.command)
      : await store.claimUpload({ uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now })
    expect(result).toEqual({ kind: 'prepared', ...plan })
    const prepared = kind === 'output' ? f.expectedClaim : withRetentionClaim(f.before, plan)
    await assertRetentionRaceSnapshot(f, prepared, Object.values(f.keys))
    await run({ ...f, plan, prepared, kind })
  } finally { await f.h.close() }
}

/** 只允许output清双键/updated及计划完成；原expiry/share/status/三账逐字段保持。 */
async function assertFinished(f: Prepared, factory: RetentionFinishFactory, before = f.prepared) {
  const operation = { ...f.plan.operation, status: 'completed', completed_at: now }
  const expected = { ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === operation.id ? operation : row),
    generations: before.generations.map(row => f.kind === 'output' && row.id === f.ids.generation
      ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: now } : row),
  }
  expect(await factory(f.h).finishRetention({ operationId: operation.id, now })).toEqual({ kind: 'completed', operation })
  await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
  return { expected, operation }
}

/** 显式非金融历史修改只用于资格/损坏分支；固定字段和值不取actual拼期望。 */
async function change(f: Prepared, before: RetentionRaceSnapshot,
  table: 'uploads' | 'generations' | 'media_cleanup_operations' | 'media_cleanup_targets', field: string,
  value: string | number | null): Promise<RetentionRaceSnapshot> {
  const key = table === 'media_cleanup_targets' ? 'operation_id' : 'id'
  const id = table === 'uploads' ? f.ids.upload : table === 'generations' ? f.ids.generation : f.plan.operation.id
  await f.h.database.execute(`UPDATE ${table} SET ${field}=${f.h.d1 ? '?' : '$1'} WHERE ${key}=${f.h.d1 ? '?' : '$2'}`, [value, id])
  return { ...before, [table]: before[table].map(row => row[key] === id ? { ...row, [field]: value } : row) }
}

/** 拒绝须在任何写入前闭合；全十七表、两账户三账及非目标Set不变。 */
async function rejectsUnchanged(f: Prepared, factory: RetentionFinishFactory, before: RetentionRaceSnapshot,
  operationId = f.plan.operation.id) {
  await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
  await expect(factory(f.h).finishRetention({ operationId, now })).rejects.toBeInstanceOf(Error)
  await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
}

/** 只观察驱动真实拒绝，透明保留query/batch参数、返回、异常对象及原stack。 */
function observeDriver(native: RetentionFinishNative) {
  const errors: Array<{ method: string; error: unknown; stack: string | undefined }> = []
  const record = (method: string, error: unknown): never => {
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

/** 注册结构而非假实现；真正业务red/green及driver证据必须由后继原生工厂运行。 */
export function registerMediaRetentionFinishContract(backend: BusinessBackend, factory: RetentionFinishFactory) {
  for (const kind of ['upload', 'output'] as const) describe(`${backend} ${kind}到期原子收尾`, () => {
    it('首次只改精确允许字段，新工厂重放保持原完成时间', async () => {
      await usingPrepared(backend, kind, async f => {
        const { expected, operation } = await assertFinished(f, factory)
        expect(await factory(f.h).finishRetention({ operationId: operation.id, now: '2036-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', operation })
        await assertRetentionRaceSnapshot(f, expected, Object.values(f.keys))
      })
    })
    it('来源物理缺失仍沿持久计划完成，不复活来源或金融', async () => {
      await usingPrepared(backend, kind, async f => {
        // 明确缺行历史，不伪造账号注销或宣称已执行对象删除。
        await f.h.database.execute("DELETE FROM generations WHERE id='source'")
        await f.h.database.execute("DELETE FROM uploads WHERE id='upload'")
        const before = { ...f.prepared, generations: f.prepared.generations.filter(row => row.id !== f.ids.generation),
          uploads: f.prepared.uploads.filter(row => row.id !== f.ids.upload) }
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        await assertFinished(f, factory, before)
      })
    })
    it('completed重放不重新授权损坏旧target或后来来源', async () => {
      await usingPrepared(backend, kind, async f => {
        const { expected, operation } = await assertFinished(f, factory)
        let before = await change(f, expected, 'media_cleanup_targets', 'captured_live', null)
        before = await change(f, before, 'uploads', 'expired_at', null)
        before = await change(f, before, 'generations', 'output_r2_key', 'outputs/later')
        expect(await factory(f.h).finishRetention({ operationId: operation.id, now: '2037-01-01T00:00:00.000Z' }))
          .toEqual({ kind: 'existing', operation })
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
      })
    })
    it('upload摘要后变不重新授予冻结责任', async () => {
      await usingPrepared(backend, kind, async f => {
        const before = await change(f, f.prepared, 'uploads', 'sha256', 'later-hash')
        await assertFinished(f, factory, before)
      })
    })
    const operationDamage: Array<[string, string | null]> = [
      ['kind', 'takedown'], ['status', 'reserved'], ['source_user_id', null], ['source_user_id', 'other'],
      ['source_r2_key', null], ['source_r2_key', 'wrong'], ['source_upload_id', null], ['source_upload_id', 'wrong'],
      ['source_id', kind === 'output' ? null : 'unexpected'], ['source_id', 'wrong-generation'],
      ['sha256', 'unexpected'], ['source_upload_expired_at', '2035-01-01'], ['report_id', 'unexpected'],
      ['action', 'remove'], ['admin_id', 'unexpected'], ['resolution_note', 'unexpected'], ['prepared_at', null],
    ]
    for (const [field, value] of operationDamage) it(`坏完整operation ${field}=${String(value)}整退`, async () => {
      await usingPrepared(backend, kind, async f => {
        await rejectsUnchanged(f, factory, await change(f, f.prepared, 'media_cleanup_operations', field, value))
      })
    })
    const targetDamage: Array<[string, string | number | null]> = [
      ['kind', kind === 'output' ? 'upload' : 'generation'], ['target_id', 'wrong'], ['user_id', 'other'],
      ['r2_key', null], ['r2_key', 'wrong'], ['captured_live', null], ['captured_live', 0],
      ['refund_required', 1], ['notify_owner', 1], ['poster_key', 'wrong-poster'],
    ]
    if (kind === 'output') targetDamage.push(['poster_key', null])
    for (const [field, value] of targetDamage) it(`坏完整target ${field}=${String(value)}整退`, async () => {
      await usingPrepared(backend, kind, async f => {
        await rejectsUnchanged(f, factory, await change(f, f.prepared, 'media_cleanup_targets', field, value))
      })
    })
    for (const variant of ['missing-operation', 'missing-target', 'extra-target', 'wrong-namespace'] as const) {
      it(`${variant}不补造或扩大计划`, async () => {
        await usingPrepared(backend, kind, async f => {
          const p = (i: number) => f.h.d1 ? '?' : `$${i}`
          let before = f.prepared, operationId = f.plan.operation.id
          if (variant === 'extra-target') {
            const extra = { ...f.plan.targets[0], target_id: 'other-source' }
            await f.h.database.execute(`INSERT INTO media_cleanup_targets
              (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
              VALUES (${Array.from({ length: 9 }, (_, i) => p(i + 1)).join(',')})`, Object.values(extra))
            before = { ...before, media_cleanup_targets: [...before.media_cleanup_targets, extra] }
          } else if (variant === 'wrong-namespace') {
            // 旧计划改ID时先删子行，再写回明确完整快照，避免FK错误冒充业务拒绝。
            operationId = 'report:retention-wrong-namespace'
            await f.h.database.execute(`DELETE FROM media_cleanup_targets WHERE operation_id=${p(1)}`, [f.plan.operation.id])
            await f.h.database.execute(`UPDATE media_cleanup_operations SET id=${p(1)} WHERE id=${p(2)}`, [operationId, f.plan.operation.id])
            const target = { ...f.plan.targets[0], operation_id: operationId }
            await f.h.database.execute(`INSERT INTO media_cleanup_targets
              (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
              VALUES (${Array.from({ length: 9 }, (_, i) => p(i + 1)).join(',')})`, Object.values(target))
            before = { ...before, media_cleanup_operations: before.media_cleanup_operations.map(row => ({ ...row, id: operationId })),
              media_cleanup_targets: [target] }
          } else {
            await f.h.database.execute(`DELETE FROM media_cleanup_targets WHERE operation_id=${p(1)}`, [operationId])
            before = { ...before, media_cleanup_targets: [] }
            if (variant === 'missing-operation') {
              await f.h.database.execute(`DELETE FROM media_cleanup_operations WHERE id=${p(1)}`, [operationId])
              before = { ...before, media_cleanup_operations: [] }
            }
          }
          await rejectsUnchanged(f, factory, before, operationId)
        })
      })
    }
    const sourceDamage: Array<[string, string | null]> = kind === 'upload'
      ? [['user_id', 'other'], ['r2_key', 'new-key'], ['expired_at', null]]
      : [['user_id', 'other'], ['upload_id', 'other-upload'], ['expired_at', null],
        ['output_r2_key', 'new-output'], ['share_poster_key', 'new-poster']]
    for (const [field, value] of sourceDamage) it(`存续来源 ${field}异值不得清新对象`, async () => {
      await usingPrepared(backend, kind, async f => {
        await rejectsUnchanged(f, factory, await change(f, f.prepared, kind === 'upload' ? 'uploads' : 'generations', field, value))
      })
    })
    for (const failure of ['check', 'unique'] as const) it(`真实尾${failure}保持原Error/stack且十七表整退`, async () => {
      await usingPrepared(backend, kind, async f => {
        await f.h.database.execute(`CREATE TABLE retention_finish_tail(ok INTEGER CONSTRAINT retention_finish_tail_check CHECK(ok=1),
          marker TEXT CONSTRAINT retention_finish_tail_unique UNIQUE)`)
        if (failure === 'unique') await f.h.database.execute("INSERT INTO retention_finish_tail VALUES(1,'duplicate')")
        const body = `INSERT INTO retention_finish_tail VALUES(${failure === 'check' ? 0 : 1},'duplicate');`
        if (f.h.d1) await f.h.database.execute(`CREATE TRIGGER retention_finish_tail AFTER UPDATE ON media_cleanup_operations
          WHEN NEW.status='completed' BEGIN ${body} END`)
        else {
          await f.h.database.execute(`CREATE FUNCTION retention_finish_tail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.status='completed' THEN ${body} END IF; RETURN NEW; END $$`)
          await f.h.database.execute(`CREATE TRIGGER retention_finish_tail AFTER UPDATE ON media_cleanup_operations
            FOR EACH ROW EXECUTE FUNCTION retention_finish_tail()`)
        }
        const observed = observeDriver(f.h)
        const error: unknown = await factory(observed.native).finishRetention({ operationId: f.plan.operation.id, now })
          .catch((error: unknown) => error)
        expect(observed.errors).toHaveLength(1)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.errors[0].error)
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.errors[0].stack)
        expect(observed.errors[0].stack).toBeTruthy()
        expect(observed.errors[0].method).toBe(f.h.d1 ? 'batch' : 'query')
        expect(String(error)).toContain(failure === 'check' ? 'retention_finish_tail_check'
          : f.h.d1 ? 'retention_finish_tail.marker' : 'retention_finish_tail_unique')
        await assertRetentionRaceSnapshot(f, f.prepared, Object.values(f.keys))
        await f.h.database.execute(`DROP TRIGGER retention_finish_tail${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
        await assertFinished(f, factory)
      })
    })
  })

  describe(`${backend} output到期收尾兼容边界`, () => {
    for (const cleared of ['output_r2_key', 'share_poster_key', 'both']) it(`已removed且${cleared}已NULL合法`, async () => {
      await usingPrepared(backend, 'output', async f => {
        let before = await change(f, f.prepared, 'generations', 'removed_at', '2035-02-11T00:00:00.000Z')
        for (const field of cleared === 'both' ? ['output_r2_key', 'share_poster_key'] : [cleared]) {
          before = await change(f, before, 'generations', field, null)
        }
        await assertFinished(f, factory, before)
      })
    })
    it('不重授当前upload的owner/hash；gen冻结关联仍相同即可', async () => {
      await usingPrepared(backend, 'output', async f => {
        let before = await change(f, f.prepared, 'uploads', 'user_id', 'other')
        before = await change(f, before, 'uploads', 'sha256', 'later-hash')
        await assertFinished(f, factory, before)
      })
    })
  })
}
