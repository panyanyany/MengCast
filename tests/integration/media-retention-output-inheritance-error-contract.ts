import { describe, expect, it } from 'vitest'
import type { BusinessBackend } from './business-harness'
import { setupMediaRetentionOutputInheritanceFixture, expectedRetentionOutputInheritedTargets,
  expectedRetentionOutputCapture } from './media-retention-output-inheritance-fixture'
import type { RetentionOutputInheritanceFactory } from './media-retention-output-inheritance-contract'
import { assertRetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionOutputInheritanceFixture>>
type Native = Parameters<RetentionOutputInheritanceFactory>[0]
const operationDamage: Array<[string, string | null]> = [
  ['source_id', null], ['source_id', 'other-source'],
  ['source_user_id', null], ['source_user_id', 'other'],
  ['source_r2_key', null], ['source_r2_key', 'changed-output'],
  ['source_upload_id', null], ['source_upload_id', 'other-upload'],
  ['sha256', 'unexpected-hash'], ['report_id', 'unexpected-report'],
  ['action', 'remove'], ['admin_id', 'unexpected-admin'], ['resolution_note', 'unexpected-note'],
  ['source_upload_expired_at', '2035-01-01T00:00:00.000Z'], ['prepared_at', null],
  ['kind', 'retention_upload'], ['kind', 'takedown'],
]
const targetDamage: Array<[string, string | number | null]> = [
  ['kind', 'upload'], ['target_id', 'wrong-generation'], ['user_id', 'other'],
  ['r2_key', null], ['r2_key', 'changed-output'], ['poster_key', 'changed-poster'],
  ['poster_key', null], ['refund_required', 1], ['notify_owner', 1],
  ['captured_live', 0], ['captured_live', null],
]
const sourceDamage: Array<[string, string | null]> = [
  ['expired_at', null], ['user_id', 'other'], ['upload_id', 'other-upload'],
  ['output_r2_key', 'changed-output'], ['output_r2_key', ''],
  ['share_poster_key', 'changed-poster'], ['share_poster_key', ''],
]

/** 非金融损坏历史必须先真正过schema；失败只能来自随后真实capture。 */
async function damage(f: Fixture, table: string, key: string, id: string,
  field: string, value: string | number | null) {
  await f.h.database.execute(`UPDATE ${table} SET ${field}=${f.h.d1 ? '?' : '$1'}
    WHERE ${key}=${f.h.d1 ? '?' : '$2'}`, [value, id])
}

/** 显式历史插入全部已知列，不依赖actual返回补值或绕过账务领域能力。 */
async function insertHistory(f: Fixture, table: string, row: object) {
  const columns = Object.keys(row)
  await f.h.database.execute(`INSERT INTO ${table} (${columns.join(',')}) VALUES
    (${columns.map((_, i) => f.h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(row))
}

/** 损坏后的持久状态是零写基线；完整Error、十七表、双账户三账和Set均核验。 */
async function rejectsUnchanged(f: Fixture, factory: RetentionOutputInheritanceFactory) {
  const before = await f.snapshot()
  const error: unknown = await factory(f.h).captureReport(f.captureCommand).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw new Error('Expected output inheritance validation Error')
  expect(error.message).not.toBe('')
  expect(error.stack).toBeTruthy()
  await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
}

/** 透明代理原生调用；保留SQL、参数、结果及Error身份，不制造数据库错误。 */
function observeDriver(native: Native) {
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

/** 只在B推进prepared时触发真正CHECK/UNIQUE；A已有认领和计划不受触发器影响。 */
async function installTailFailure(f: Fixture, kind: 'check' | 'unique') {
  await f.h.database.execute(`CREATE TABLE output_inheritance_tail(
    ok INTEGER CONSTRAINT output_inheritance_tail_check CHECK(ok=1),
    marker TEXT CONSTRAINT output_inheritance_tail_unique UNIQUE)`)
  if (kind === 'unique') await f.h.database.execute("INSERT INTO output_inheritance_tail VALUES(1,'duplicate')")
  const insert = `INSERT INTO output_inheritance_tail VALUES(${kind === 'check' ? 0 : 1},'duplicate');`
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER output_inheritance_tail AFTER UPDATE ON media_cleanup_operations
      WHEN NEW.id='report:retention-inheritance' AND NEW.status='prepared' BEGIN ${insert} END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION output_inheritance_tail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='report:retention-inheritance' AND NEW.status='prepared' THEN ${insert} END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER output_inheritance_tail AFTER UPDATE ON media_cleanup_operations
      FOR EACH ROW EXECUTE FUNCTION output_inheritance_tail()`)
  }
}

/** 共享失败合同仅结构声明；业务红绿由后继真实适配器执行，不使用fake capture。 */
export function registerMediaRetentionOutputInheritanceErrorContract(backend: BusinessBackend,
  factory: RetentionOutputInheritanceFactory) {
  describe(`${backend}成片责任继承失败合同`, () => {
    for (const [field, value] of operationDamage) it(`相关namespace完整操作损坏：${field}=${String(value)}`, async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend)
      try {
        // canonical ID/source upload/原target至少一条关系仍在，必须先关联再严格校整计划。
        await damage(f, 'media_cleanup_operations', 'id', f.donor.operation.id, field, value)
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    it('namespace错canonical编号，目标合法迁移且FK有效仍整体拒绝', async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend)
      try {
        const operation = { ...f.donor.operation, id: 'retention_output:wrong-source' }
        await insertHistory(f, 'media_cleanup_operations', operation)
        await damage(f, 'media_cleanup_targets', 'operation_id', f.donor.operation.id, 'operation_id', operation.id)
        await f.h.database.execute(`DELETE FROM media_cleanup_operations WHERE id=${f.h.d1 ? '?' : '$1'}`,
          [f.donor.operation.id])
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const [field, value] of targetDamage) it(`相关完整目标损坏：${field}=${String(value)}`, async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend)
      try {
        await damage(f, 'media_cleanup_targets', 'operation_id', f.donor.operation.id, field, value)
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const mode of ['missing', 'multiple'] as const) it(`相关A目标必须唯一完整：${mode}`, async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend)
      try {
        if (mode === 'missing') {
          await f.h.database.execute(`DELETE FROM media_cleanup_targets WHERE operation_id=${f.h.d1 ? '?' : '$1'}`,
            [f.donor.operation.id])
        } else await insertHistory(f, 'media_cleanup_targets', { ...f.donor.targets[0], target_id: 'extra-invalid-target' })
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const [field, value] of sourceDamage) it(`存续gen与冻结责任不一致：${field}=${String(value)}`, async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend)
      try {
        await damage(f, 'generations', 'id', f.ids.generation, field, value)
        await rejectsUnchanged(f, factory)
      } finally { await f.h.close() }
    })

    for (const [field, value] of [['refund_required', 1], ['user_id', 'other'],
      ['r2_key', 'legacy-different-output'], ['poster_key', 'legacy-different-poster']] as const) {
      it(`唯一合法旧borrowed与新output责任冲突：${field}`, async () => {
        const f = await setupMediaRetentionOutputInheritanceFixture(backend)
        try {
          // 来源确已删除，旧removed guard不能提前挡住案例；仍保留真实原扣费历史。
          await f.h.database.execute(`DELETE FROM generations WHERE id=${f.h.d1 ? '?' : '$1'}`, [f.ids.generation])
          const operation = { ...f.operation, id: 'report:older', report_id: 'older-report',
            status: 'prepared', prepared_at: f.now }
          await insertHistory(f, 'media_cleanup_operations', operation)
          await insertHistory(f, 'media_cleanup_targets', { ...f.donor.targets[0], operation_id: operation.id,
            notify_owner: 0, captured_live: 0, [field]: value })
          await rejectsUnchanged(f, factory)
        } finally { await f.h.close() }
      })
    }

    for (const kind of ['check', 'unique'] as const) it(`真实B尾${kind}原身份/stack全退，解除后实际恢复`, async () => {
      const f = await setupMediaRetentionOutputInheritanceFixture(backend, 'tail-hash')
      try {
        await installTailFailure(f, kind)
        const observed = observeDriver(f.h), before = await f.snapshot()
        const error: unknown = await factory(observed.native).captureReport(f.captureCommand).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(observed.errors).toHaveLength(1)
        expect(observed.errors[0].method).toBe(f.h.d1 ? 'batch' : 'query')
        expect(error).toBe(observed.errors[0].error)
        if (!(error instanceof Error)) throw new Error('Expected native output inheritance tail Error')
        expect(error.stack).toBe(observed.errors[0].stack)
        expect(error.stack).toBeTruthy()
        const constraint = kind === 'check' ? 'output_inheritance_tail_check'
          : f.h.d1 ? 'output_inheritance_tail.marker' : 'output_inheritance_tail_unique'
        expect(error.message).toContain(constraint)
        await assertRetentionRaceSnapshot(f, before, Object.values(f.keys))
        await f.h.database.execute(`DROP TRIGGER output_inheritance_tail${f.h.d1 ? '' : ' ON media_cleanup_operations'}`)
        const targets = expectedRetentionOutputInheritedTargets()
        expect(await factory(f.h).captureReport(f.captureCommand)).toEqual({ kind: 'prepared',
          operation: { ...f.operation, status: 'prepared', prepared_at: f.captureNow }, targets })
        await assertRetentionRaceSnapshot(f, expectedRetentionOutputCapture(f, before, targets), Object.values(f.keys))
      } finally { await f.h.close() }
    })
  })
}
