import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { MediaCleanupOperationRow } from '../../src/server/media-cleanup-store'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { createD1TakedownRecoveryStore } from '../../src/server/platform/database/d1-takedown-recovery-store'
import { createPostgresTakedownRecoveryStore } from '../../src/server/platform/database/postgres-takedown-recovery-store'
import type { BusinessBackend } from './business-harness'
import { setupTakedownRecoveryFixture, recoveryNow, observeRecoveryCall } from './takedown-recovery-fixture'
import { expectedResolutionOperation } from './takedown-resolution-action-contract'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { expectedRecoveryCompleted, orderedRecovery, recoveryRemove, recoveryReject,
  type RecoveryFactory, type RecoveryFixture, type RecoverySnapshot } from './takedown-recovery-action-contract'

const laterReport = 'zz-recovery-success'
/** 后项有独立真实报告，按稳定ID排在原remove之后，不伪造候选顺序。 */
export function recoveryLaterReject() {
  return expectedResolutionOperation({ reportId: laterReport, action: 'reject', generationId: null,
    adminId: 'frozen-recovery-admin', note: `冻结说明:${laterReport}`, now: recoveryNow }, null)
}

/** 唯一允许的尝试字段变化；所有账务、冻结身份及非目标行保持。 */
export function expectedRecoveryAttempt(before: RecoverySnapshot, id: string): RecoverySnapshot {
  return { ...before, media_cleanup_operations: before.media_cleanup_operations.map(o =>
    o.id === id ? { ...o, last_attempt_at: recoveryNow } : o) }
}

/** prepared保留已提交退款与逻辑屏障；finish未提交，报告及输出指针仍原值。 */
export function expectedRecoveryPrepared(before: RecoverySnapshot, operation: MediaCleanupOperationRow,
  attempted = true): RecoverySnapshot {
  const completed = expectedRecoveryCompleted(before, operation, { attempt: attempted })
  return { ...completed,
    media_cleanup_operations: completed.media_cleanup_operations.map(o => o.id === operation.id
      ? { ...o, status: 'prepared', completed_at: null } : o),
    takedown_requests: before.takedown_requests,
    generations: completed.generations.map(g => {
      const original = before.generations.find(row => row.id === g.id)!
      return { ...g, output_r2_key: original.output_r2_key, share_poster_key: original.share_poster_key }
    }),
    admin_audit: before.admin_audit, email_outbox: before.email_outbox,
  }
}

/** 仅拦原remove的真实审计INSERT，后项同物理库仍能正常提交审计。 */
export async function installRecoveryAuditFailure(f: RecoveryFixture) {
  await f.h.database.execute('CREATE TABLE runner_audit_guard(ok INTEGER CHECK(ok=1))')
  if (f.h.d1) {
    await f.h.database.execute(`CREATE TRIGGER runner_audit_guard BEFORE INSERT ON admin_audit
      WHEN NEW.target_id='resolution' BEGIN INSERT INTO runner_audit_guard VALUES(0); END`)
  } else {
    await f.h.database.execute(`CREATE FUNCTION runner_audit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.target_id='resolution' THEN INSERT INTO runner_audit_guard VALUES(0); END IF; RETURN NEW; END $$`)
    await f.h.database.execute(`CREATE TRIGGER runner_audit_guard BEFORE INSERT ON admin_audit
      FOR EACH ROW EXECUTE FUNCTION runner_audit_guard()`)
  }
}

/** 日志带操作ID及同一原异常，不附冻结说明、邮箱或报告内容。 */
function assertRecoveryLog(log: MockInstance<typeof console.error>, id: string, error: unknown) {
  const entry = log.mock.calls.find(args => args.includes(error))
  expect(entry).toBeDefined()
  const text = entry!.filter(arg => arg !== error)
    .map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')
  expect(text).toContain(id)
  for (const privateText of ['reporter@example.com', 'owner@example.com', '冻结说明', '处理说明']) {
    expect(text).not.toContain(privateText)
  }
}
function assertAggregate(error: unknown, original: unknown) {
  expect(error).toBeInstanceOf(AggregateError)
  if (!(error instanceof AggregateError)) throw new Error('Expected AggregateError')
  expect(error.errors).toHaveLength(1)
  expect(error.errors[0]).toBe(original)
  if (original instanceof Error) expect(error.errors[0].stack).toBe(original.stack)
}

/** Date仅固定可信业务时钟；真实异步、原生事务和物理对象保持。 */
async function usingFailure(backend: BusinessBackend,
  run: (f: RecoveryFixture, log: MockInstance<typeof console.error>) => Promise<void>,
  options: Parameters<typeof setupTakedownRecoveryFixture>[1] = { rejectCount: 0 }) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(recoveryNow)
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = await setupTakedownRecoveryFixture(backend, options)
  try { await run(f, log) } finally { await f.h.close(); vi.useRealTimers(); vi.restoreAllMocks() }
}

/** 未注册的真实失败合同，后继noop与实际runner注册才产生业务红绿。 */
export function registerTakedownRecoveryErrorContract(backend: BusinessBackend, factory: RecoveryFactory) {
  describe(`${backend} 下架恢复原错与失败隔离`, () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    for (const field of ['report_id', 'admin_id', 'action', 'source_id', 'resolution_note'] as const) {
      it(`冻结${field}损坏或reject空说明诊断，attempt保留且后项真实完成`, async () => {
        await usingFailure(backend, async (f, log) => {
          const bad = field === 'resolution_note' ? recoveryReject(0) : recoveryRemove(f)
          if (field === 'source_id') {
            await f.h.database.execute("UPDATE media_cleanup_operations SET source_id=NULL WHERE id='report:resolution'")
          } else if (field === 'resolution_note') {
            await f.h.database.execute("UPDATE media_cleanup_operations SET resolution_note='' WHERE id='report:recovery-reject-000'")
          } else await f.damageIdentity(bad.id, field)
          await f.addReject(laterReport)
          const before = await f.snapshot()
          const error = await factory(f.runnerDependencies)({ now: recoveryNow }).catch(value => value)
          expect(error).toBeInstanceOf(AggregateError)
          expect(error.errors).toHaveLength(1)
          expect(error.errors[0]).toBeInstanceOf(Error)
          expect(error.errors[0].message).toContain(bad.id)
          if (field === 'resolution_note') expect(error.errors[0].message).toContain('note_required')
          assertRecoveryLog(log, bad.id, error.errors[0])
          const expected = expectedRecoveryCompleted(expectedRecoveryAttempt(before, bad.id), recoveryLaterReject())
          expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expected))
          expect(f.send).toHaveBeenCalledTimes(1)
          expect(f.bucket.gets).toEqual([])
          expect(f.bucket.deletes).toEqual([])
        }, field === 'resolution_note' ? { reserveRemove: false, rejectCount: 1 } : { rejectCount: 0 })
      })
    }

    for (const phase of ['get', 'stream', 'delete', 'finish', 'audit'] as const) {
      it(`真实${phase}原错不被聚合替换；后项提交且保留已完成的物理/账务效果`, async () => {
        await usingFailure(backend, async (f, log) => {
          await f.addReject(laterReport)
          const remove = recoveryRemove(f), before = await f.snapshot()
          // 非Error对象也必须原样保留；stream/delete使用有真实stack的Error。
          const controlled = phase === 'get' ? Object.freeze({ kind: 'native-upstream' }) : new Error(`controlled ${phase}`)
          const finish = observeRecoveryCall(f.dependencies.finish.finishReport.bind(f.dependencies.finish))
          if (phase === 'get') f.bucket.failGet(controlled)
          if (phase === 'stream') f.bucket.failStream(controlled)
          if (phase === 'delete') f.bucket.failDelete('outputs/poster', controlled)
          if (phase === 'finish') {
            await f.installFinishFailure()
            f.runnerDependencies.resolution.finish = { finishReport: finish.invoke }
          }
          if (phase === 'audit') await installRecoveryAuditFailure(f)
          const error = await factory(f.runnerDependencies)({ now: recoveryNow }).catch(value => value)
          const original = phase === 'finish' ? finish.original() : phase === 'audit' ? f.errors[0]?.error : controlled
          expect(original).toBeDefined()
          assertAggregate(error, original)
          assertRecoveryLog(log, remove.id, original)
          let first: RecoverySnapshot
          if (phase === 'get' || phase === 'stream') first = expectedRecoveryAttempt(before, remove.id)
          else if (phase === 'audit') {
            first = expectedRecoveryCompleted(before, remove)
            first = { ...first, admin_audit: before.admin_audit, email_outbox: before.email_outbox }
          } else first = expectedRecoveryPrepared(before, remove)
          const expected = expectedRecoveryCompleted(first, recoveryLaterReject())
          expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expected))
          const physical = ['uploads/isolated', 'outputs/isolated', 'posters/isolated']
          if (phase === 'get' || phase === 'stream') physical.push('uploads/frozen', 'outputs/final', 'outputs/poster')
          if (phase === 'delete') physical.push('uploads/frozen', 'outputs/poster')
          expect(f.bucket.present).toEqual(new Set(physical))
          expect(f.send).toHaveBeenCalledTimes(1)
          if (phase === 'audit') {
            const committed = await f.snapshot(), events = [...f.events]
            await factory(f.runnerDependencies)({ now: recoveryNow })
            expect(await f.snapshot()).toEqual(committed)
            expect(f.events).toEqual(events)
            expect(f.calls.audit).toBe(2)
          }
        })
      })
    }

    for (const phase of ['scan', 'claim', 'after-item'] as const) {
      it(`实际driver ${phase}基础故障立即原对象优先，不转空批或AggregateError`, async () => {
        await usingFailure(backend, async (f, log) => {
          await f.addReject(laterReport)
          const before = await f.snapshot(), observed = observeRecoveryDriver(f.h)
          const native = f.h.d1 ? createD1TakedownRecoveryStore(observed.native.d1!)
            : createPostgresTakedownRecoveryStore(observed.native.pool!)
          let renamed = false
          const rename = async () => {
            await f.h.database.execute('ALTER TABLE media_cleanup_operations RENAME TO recovery_unavailable')
            renamed = true
          }
          const mediaError = new Error('first item media failure')
          if (phase === 'after-item') f.bucket.failGet(mediaError)
          const store = {
            async dueIds(command: Parameters<typeof native.dueIds>[0]) {
              const ids = await native.dueIds(command)
              if (phase === 'claim') await rename()
              return ids
            },
            async claimAttempt(command: Parameters<typeof native.claimAttempt>[0]) {
              if (phase === 'after-item' && command.id === recoveryLaterReject().id) await rename()
              return native.claimAttempt(command)
            },
          }
          try {
            if (phase === 'scan') await rename()
            const error = await factory({ ...f.runnerDependencies, store })({ now: recoveryNow }).catch(value => value)
            expect(observed.errors).toHaveLength(1)
            expect(error).toBe(observed.errors[0].error)
            expect(error).not.toBeInstanceOf(AggregateError)
            expect(error.stack).toBe(observed.errors[0].stack)
            expect(observed.errors[0].stack).toBeTruthy()
            if (phase === 'after-item') assertRecoveryLog(log, 'report:resolution', mediaError)
          } finally {
            if (renamed) await f.h.database.execute('ALTER TABLE recovery_unavailable RENAME TO media_cleanup_operations')
          }
          expect(await f.snapshot()).toEqual(phase === 'after-item' ? expectedRecoveryAttempt(before, 'report:resolution') : before)
          expect(f.events).toEqual([])
          expect(f.bucket.deletes).toEqual([])
        })
      })
    }

    it('真实prepared物理失败已退款，NULL remove note合法恢复且三账不重复', async () => {
      await usingFailure(backend, async f => {
        await f.h.database.execute("UPDATE media_cleanup_operations SET resolution_note=NULL WHERE id='report:resolution'")
        const before = await f.snapshot(), remove = { ...recoveryRemove(f), resolution_note: null }
        const physicalError = new Error('prepared physical failure')
        f.bucket.failDelete('outputs/poster', physicalError)
        await expect(resolveTakedown(f.dependencies, f.commandFor(remove))).rejects.toBe(physicalError)
        expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expectedRecoveryPrepared(before, remove, false)))
        expect(f.bucket.present).toEqual(new Set(['uploads/frozen', 'outputs/poster',
          'uploads/isolated', 'outputs/isolated', 'posters/isolated']))
        const prepared = await f.snapshot()
        expect(prepared.media_cleanup_operations.find(o => o.id === remove.id)?.last_attempt_at).toBeNull()
        f.bucket.recoverDelete('outputs/poster')
        await factory(f.runnerDependencies)({ now: recoveryNow })
        expect(orderedRecovery(await f.snapshot())).toEqual(orderedRecovery(expectedRecoveryCompleted(before, remove)))
        const completed = await f.snapshot()
        expect(completed.credit_ledger).toEqual(prepared.credit_ledger)
        expect(completed.credit_grants).toEqual(prepared.credit_grants)
        expect(completed.users).toEqual(prepared.users)
        expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
          .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
        expect(f.bucket.gets).toEqual(['uploads/frozen'])
        expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
        expect(f.calls.audit).toBe(1)
        expect(f.send).toHaveBeenCalledTimes(2)
      })
    })
  })
}
