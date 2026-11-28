import { describe, expect, it } from 'vitest'
import type { MediaRetentionExecutorDependencies } from '../../src/server/media-retention-executor'
import type { MediaRetentionFinishStore } from '../../src/server/media-retention-finish-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { createD1MediaRetentionFinishStore } from '../../src/server/platform/database/d1-media-retention-finish-store'
import { createPostgresMediaRetentionFinishStore } from '../../src/server/platform/database/postgres-media-retention-finish-store'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionInheritanceFixture } from './media-retention-inheritance-fixture'
import { setupMediaRetentionOutputInheritanceFixture } from './media-retention-output-inheritance-fixture'
import { createCleanupObjectRecorder } from './media-cleanup-executor-fixture'
import { assertRetentionRaceSnapshot, type RetentionRaceSnapshot } from './media-retention-race-support'

type Factory = (deps: MediaRetentionExecutorDependencies) =>
  (operationId: string, now: string) => ReturnType<MediaRetentionFinishStore['finishRetention']>
type Kind = 'upload' | 'output'
type Fixture = Awaited<ReturnType<typeof prepared>>
const now = '2035-02-14T00:00:00.000Z'

/** 复用两类真实claim+B reserved夹具，不另造账务或从执行结果回填计划。 */
async function prepared(backend: BusinessBackend, kind: Kind) {
  const f = kind === 'upload' ? await setupMediaRetentionInheritanceFixture(backend)
    : await setupMediaRetentionOutputInheritanceFixture(backend)
  const objects = createCleanupObjectRecorder(f.donor.targets)
  const native = { query: f.h.d1 ? createD1MediaCleanupQueryStore(f.h.d1) : createPostgresMediaCleanupQueryStore(f.h.pool!),
    finish: f.h.d1 ? createD1MediaRetentionFinishStore(f.h.d1) : createPostgresMediaRetentionFinishStore(f.h.pool!) }
  return { ...f, kind, objects, executorNative: native }
}

/** 每例关闭真实独立库；受控对象集合不冒充R2，隔离对象与备份始终纳入全量检查。 */
async function usingFixture(backend: BusinessBackend, kind: Kind, run: (f: Fixture) => Promise<void>) {
  const f = await prepared(backend, kind)
  try { await run(f) } finally { await f.h.close() }
}

/** 透明委派真实query/finish，记录原异常和顺序；对象成功才同步已知完整Set。 */
function observe(f: Fixture) {
  const events: string[] = []
  let original: unknown, stack: string | undefined
  async function call<T>(name: string, task: () => Promise<T>): Promise<T> {
    events.push(name)
    try { return await task() } catch (error) {
      original = error
      stack = error instanceof Error ? error.stack : undefined
      throw error
    }
  }
  const deps: MediaRetentionExecutorDependencies = {
    query: {
      findOperation: id => call('operation', () => f.executorNative.query.findOperation(id)),
      findByReport: id => call('report', () => f.executorNative.query.findByReport(id)),
      listTargets: id => call('targets', () => f.executorNative.query.listTargets(id)),
    },
    finish: { finishRetention: command => call('finish', () => f.executorNative.finish.finishRetention(command)) },
    objects: { delete: key => call(`delete:${key}`, async () => {
      await f.objects.storage.delete(key)
      f.present.delete(key)
    }) },
  }
  return { deps, events, original: () => original, stack: () => stack }
}

/** 精确允许写入只来自已知计划与命令；B reserved、全部账务/分享和冻结目标保持。 */
function completed(f: Fixture, before = f.before): RetentionRaceSnapshot {
  return { ...before, media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === f.donor.operation.id
    ? { ...f.donor.operation, status: 'completed', completed_at: now } : row),
  generations: before.generations.map(row => f.kind === 'output' && row.id === f.ids.generation
    ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: now } : row) }
}

/** 物理期望来自冻结字面计划，始终保留非目标key；不读actual执行结果构造期望。 */
function remaining(f: Fixture, deleted: readonly string[]) {
  return Object.values(f.keys).filter(key => !deleted.includes(key))
}

/** 显式非金融历史损坏/兼容值；SQL成功与全表基线先于执行断言。 */
async function change(f: Fixture, table: 'media_cleanup_operations' | 'media_cleanup_targets', field: string,
  value: string | number | null, before = f.before): Promise<RetentionRaceSnapshot> {
  const key = table === 'media_cleanup_operations' ? 'id' : 'operation_id'
  await f.h.database.execute(`UPDATE ${table} SET ${field}=${f.h.d1 ? '?' : '$1'} WHERE ${key}=${f.h.d1 ? '?' : '$2'}`,
    [value, f.donor.operation.id])
  return { ...before, [table]: before[table].map(row => row[key] === f.donor.operation.id ? { ...row, [field]: value } : row) }
}

/** 相同实际依赖合同注册双库；新执行器必须先可执行stub业务red再green。 */
export function registerMediaRetentionExecutorContract(backend: BusinessBackend, factory: Factory) {
  for (const kind of ['upload', 'output'] as const) describe(`${backend} ${kind}到期持久执行`, () => {
    it('先完整查计划再删除全部冻结键，最后原子完成且隔离保持', async () => {
      await usingFixture(backend, kind, async f => {
        const observed = observe(f), keys = kind === 'upload' ? [f.keys.upload] : [f.keys.output, f.keys.poster]
        expect(await factory(observed.deps)(f.donor.operation.id, now)).toEqual({ kind: 'completed',
          operation: { ...f.donor.operation, status: 'completed', completed_at: now } })
        expect(observed.events).toEqual(['operation', 'targets', ...keys.map(key => `delete:${key}`), 'finish'])
        expect(f.objects.successes).toEqual(keys)
        await assertRetentionRaceSnapshot(f, completed(f), remaining(f, keys))
      })
    })
    it('缺失业务来源不丢持久责任，完整删除后仍真实完成', async () => {
      await usingFixture(backend, kind, async f => {
        await f.h.database.execute("DELETE FROM generations WHERE id='source'")
        await f.h.database.execute("DELETE FROM uploads WHERE id='upload'")
        const before = { ...f.before, generations: f.before.generations.filter(row => row.id !== f.ids.generation),
          uploads: f.before.uploads.filter(row => row.id !== f.ids.upload) }
        const keys = kind === 'upload' ? [f.keys.upload] : [f.keys.output, f.keys.poster]
        await factory(observe(f).deps)(f.donor.operation.id, now)
        await assertRetentionRaceSnapshot(f, completed(f, before), remaining(f, keys))
      })
    })
    it('对象失败保原Error/stack和prepared，新实例按同快照恢复', async () => {
      await usingFixture(backend, kind, async f => {
        const error = new Error('retention object delete failed'), stack = error.stack
        const failedKey = kind === 'upload' ? f.keys.upload : f.keys.poster
        f.objects.fail(failedKey, error)
        const observed = observe(f)
        expect(await factory(observed.deps)(f.donor.operation.id, now).catch((error: unknown) => error)).toBe(error)
        expect(error.stack).toBe(stack)
        expect(observed.events).not.toContain('finish')
        const deleted = kind === 'upload' ? [] : [f.keys.output]
        await assertRetentionRaceSnapshot(f, f.before, remaining(f, deleted))
        f.objects.recover(failedKey)
        await factory(observe(f).deps)(f.donor.operation.id, now)
        const keys = kind === 'upload' ? [f.keys.upload] : [f.keys.output, f.keys.poster]
        expect(f.objects.attempts).toEqual(kind === 'upload' ? [f.keys.upload, f.keys.upload]
          : [f.keys.output, f.keys.poster, f.keys.output, f.keys.poster])
        await assertRetentionRaceSnapshot(f, completed(f), remaining(f, keys))
      })
    })
    it('真实尾CHECK不回滚已删对象，DB整退后新实例可恢复', async () => {
      await usingFixture(backend, kind, async f => {
        await f.h.database.execute('CREATE TABLE retention_executor_tail(ok INTEGER CONSTRAINT retention_executor_tail_check CHECK(ok=1))')
        if (f.h.d1) await f.h.database.execute(`CREATE TRIGGER retention_executor_tail AFTER UPDATE ON media_cleanup_operations
          WHEN NEW.status='completed' BEGIN INSERT INTO retention_executor_tail VALUES(0); END`)
        else {
          await f.h.database.execute(`CREATE FUNCTION retention_executor_tail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.status='completed' THEN INSERT INTO retention_executor_tail VALUES(0); END IF; RETURN NEW; END $$`)
          await f.h.database.execute(`CREATE TRIGGER retention_executor_tail AFTER UPDATE ON media_cleanup_operations
            FOR EACH ROW EXECUTE FUNCTION retention_executor_tail()`)
        }
        const observed = observe(f)
        const error: unknown = await factory(observed.deps)(f.donor.operation.id, now).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(String(error)).toContain('retention_executor_tail_check')
        const keys = kind === 'upload' ? [f.keys.upload] : [f.keys.output, f.keys.poster]
        expect(f.objects.successes).toEqual(keys)
        await assertRetentionRaceSnapshot(f, f.before, remaining(f, keys))
        await f.h.database.execute(`DROP TRIGGER retention_executor_tail${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
        await factory(observe(f).deps)(f.donor.operation.id, now)
        expect(f.objects.successes).toEqual([...keys, ...keys])
        await assertRetentionRaceSnapshot(f, completed(f), remaining(f, keys))
      })
    })
    it('completed坏旧target只finish existing，不读targets不删对象', async () => {
      await usingFixture(backend, kind, async f => {
        await factory(observe(f).deps)(f.donor.operation.id, now)
        const expected = await change(f, 'media_cleanup_targets', 'captured_live', null, completed(f))
        const observed = observe(f), attempts = [...f.objects.attempts]
        expect(await factory(observed.deps)(f.donor.operation.id, '2036-01-01T00:00:00.000Z'))
          .toEqual({ kind: 'existing', operation: { ...f.donor.operation, status: 'completed', completed_at: now } })
        expect(observed.events).toEqual(['operation', 'finish'])
        expect(f.objects.attempts).toEqual(attempts)
        const keys = kind === 'upload' ? [f.keys.upload] : [f.keys.output, f.keys.poster]
        await assertRetentionRaceSnapshot(f, expected, remaining(f, keys))
      })
    })
    for (const damage of ['kind', 'canonical', 'NULL-live', 'refund', 'extra-last']) it(`坏计划${damage}先于任何外部delete`, async () => {
      await usingFixture(backend, kind, async f => {
        let before = f.before
        if (damage === 'kind') before = await change(f, 'media_cleanup_operations', 'kind', 'takedown')
        else if (damage === 'canonical') before = await change(f, 'media_cleanup_operations',
          kind === 'upload' ? 'source_upload_id' : 'source_id', 'wrong-source')
        else if (damage !== 'extra-last') before = await change(f, 'media_cleanup_targets',
          damage === 'NULL-live' ? 'captured_live' : 'refund_required', damage === 'NULL-live' ? null : 1)
        else {
          await f.h.database.execute(`INSERT INTO media_cleanup_targets
            (operation_id,kind,target_id,user_id,r2_key,poster_key,refund_required,notify_owner,captured_live)
            VALUES (${f.h.d1 ? '?' : '$1'},'upload','zz-bad','other','unrelated',NULL,0,0,NULL)`, [f.donor.operation.id])
          before = { ...before, media_cleanup_targets: [...before.media_cleanup_targets,
            { operation_id: f.donor.operation.id, kind: 'upload', target_id: 'zz-bad', user_id: 'other', r2_key: 'unrelated',
              poster_key: null, refund_required: 0, notify_owner: 0, captured_live: null }] }
        }
        const observed = observe(f)
        await expect(factory(observed.deps)(f.donor.operation.id, now)).rejects.toBeInstanceOf(Error)
        expect(f.objects.attempts).toEqual([])
        expect(observed.events).not.toContain('finish')
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
      })
    })
  })

  describe(`${backend}到期执行特殊边界`, () => {
    for (const variant of ['NULL-poster', 'empty-key', 'duplicate-key']) it(`${variant}不丢合法责任且逐键去重`, async () => {
      await usingFixture(backend, 'output', async f => {
        // 明确自洽旧快照变体，不声称这次修改属于生产claim或物理执行。
        const output = variant === 'empty-key' ? '' : f.keys.output
        const poster = variant === 'NULL-poster' ? null : variant === 'duplicate-key' ? output : f.keys.poster
        let before = await change(f, 'media_cleanup_operations', 'source_r2_key', output)
        before = await change(f, 'media_cleanup_targets', 'r2_key', output, before)
        before = await change(f, 'media_cleanup_targets', 'poster_key', poster, before)
        await f.h.database.execute(`UPDATE generations SET output_r2_key=${f.h.d1 ? '?' : '$1'},share_poster_key=${f.h.d1 ? '?' : '$2'}
          WHERE id='source'`, [output, poster])
        before = { ...before, generations: before.generations.map(row => row.id === f.ids.generation
          ? { ...row, output_r2_key: output, share_poster_key: poster } : row) }
        if (output === '') { f.present.add(''); f.objects.present.add('') }
        const observed = observe(f)
        await factory(observed.deps)(f.donor.operation.id, now)
        const keys = [...new Set([output, poster].filter((key): key is string => key !== null))]
        expect(f.objects.attempts).toEqual(keys)
        const operation = { ...f.donor.operation, source_r2_key: output, status: 'completed', completed_at: now }
        const expected = completed(f, before)
        expected.media_cleanup_operations = expected.media_cleanup_operations.map(row => row.id === operation.id ? operation : row)
        await assertRetentionRaceSnapshot(f, expected, [...Object.values(f.keys), ...(output === '' ? [''] : [])].filter(key => !keys.includes(key)))
      })
    })
    for (const table of ['media_cleanup_operations', 'media_cleanup_targets']) it(`实际${table}读取错误原对象传播且零删除`, async () => {
      await usingFixture(backend, 'output', async f => {
        await f.h.database.execute(`ALTER TABLE ${table} RENAME TO retention_executor_unavailable`)
        const observed = observe(f)
        const error: unknown = await factory(observed.deps)(f.donor.operation.id, now).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(f.objects.attempts).toEqual([])
        await f.h.database.execute(`ALTER TABLE retention_executor_unavailable RENAME TO ${table}`)
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
      })
    })
    it('缺失计划拒绝，不向对象能力授予任何删除', async () => {
      await usingFixture(backend, 'output', async f => {
        await expect(factory(observe(f).deps)('retention_output:missing', now)).rejects.toBeInstanceOf(Error)
        expect(f.objects.attempts).toEqual([])
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
      })
    })
  })
}
