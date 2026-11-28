import { describe, expect, it } from 'vitest'
import type { CleanupRefundDependencies } from '../../src/server/cleanup-refund'
import type { MediaCleanupCaptureStore, MediaCleanupFinishStore, MediaCleanupOperationRow,
  MediaCleanupQueryStore, MediaCleanupReportClaimCommand, MediaCleanupReportStore } from '../../src/server/media-cleanup-store'
import type { StorageCapability } from '../../src/server/platform/contracts'
import type { TakedownRow } from '../../src/server/types'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionFixture, resolutionSnapshot, resolutionNow, prepareDigest, expectedPrepareCapture } from './takedown-resolution-fixture'

export interface ResolutionDependencies {
  claims: MediaCleanupReportStore
  query: MediaCleanupQueryStore
  capture: MediaCleanupCaptureStore
  refund: CleanupRefundDependencies
  finish: MediaCleanupFinishStore
  objects: Pick<StorageCapability, 'get' | 'delete'>
}
type Final = { operation: MediaCleanupOperationRow; report: TakedownRow | null }
export type ResolutionResult =
  | { kind: 'invalid_action' | 'note_required' | 'not_found' | 'already_resolved' | 'generation_not_found' | 'conflict' }
  | (Final & { kind: 'existing' })
  | (Final & { kind: 'completed'; action: 'reject' })
  | (Final & { kind: 'completed'; action: 'remove'; generations: number; uploads: number; blocked: boolean;
    owners: { userId: string; videos: number }[] })
export type ResolutionFactory = (deps: ResolutionDependencies) => (command: MediaCleanupReportClaimCommand) => Promise<ResolutionResult>
type Fixture = Awaited<ReturnType<typeof setupTakedownResolutionFixture>>

/** 仅观察完整原生能力，不改任何SQL、持久行或事务结果。 */
export function observeResolution(f: Fixture) {
  const calls = { claim: 0, capture: 0, identity: 0, fail: 0, history: 0, finish: 0 }
  const events: string[] = []
  let reads = 0
  const deps: ResolutionDependencies = {
    claims: { reserveReport(command) { calls.claim++; return f.dependencies.claims.reserveReport(command) } },
    query: {
      findOperation(id) { reads++; return f.dependencies.query.findOperation(id) },
      findByReport(id) { reads++; return f.dependencies.query.findByReport(id) },
      listTargets(id) { reads++; return f.dependencies.query.listTargets(id) },
    },
    capture: { captureReport(command) { calls.capture++; return f.dependencies.capture.captureReport(command) } },
    refund: {
      identity: { async readIdentity(id, userId) {
        calls.identity++
        const result = await f.dependencies.refund.identity.readIdentity(id, userId)
        events.push(`identity:${result?.generation?.status}:${result?.generation?.refunded}`)
        return result
      } },
      failure: { async fail(command) {
        calls.fail++
        const result = await f.dependencies.refund.failure.fail(command)
        events.push('refund:committed')
        return result
      } },
      history: { assertMissingRefund(command) {
        calls.history++
        return f.dependencies.refund.history.assertMissingRefund(command)
      } },
    },
    finish: { async finishReport(command) {
      calls.finish++
      events.push('finish')
      return f.dependencies.finish.finishReport(command)
    } },
    objects: {
      get: key => f.dependencies.objects.get(key),
      async delete(key) {
        events.push(`delete:${key}`)
        await f.dependencies.objects.delete(key)
      },
    },
  }
  return { deps, calls, events, reads: () => reads }
}

/** 默认合法种子的独立认领期望；NULL来源reject不借用已有remove计划。 */
export function expectedResolutionOperation(command: MediaCleanupReportClaimCommand,
  source: 'source' | 'finished' | null = 'source'): MediaCleanupOperationRow {
  return {
    id: `report:${command.reportId}`, kind: 'takedown', status: 'reserved', created_at: command.now,
    report_id: command.reportId, action: command.action, admin_id: command.adminId, resolution_note: command.note,
    source_id: source, source_upload_id: source === null ? null : 'upload', source_user_id: source === null ? null : 'owner',
    source_r2_key: source === null ? null : 'uploads/frozen', source_sha256: null, source_upload_expired_at: null,
    sha256: null, prepared_at: null, completed_at: null, last_attempt_at: null,
  }
}

/** 首次remove的十六表允许变化独立推导；随机流水ID仅放宽ID，不放宽任何业务字段。 */
export async function assertResolutionRemoved(f: Fixture, result: ResolutionResult,
  source: 'source' | 'finished' = 'source', readsHash = true) {
  const operation = expectedResolutionOperation(f.command, source)
  const reserved = { ...f.before, media_cleanup_operations: [...f.before.media_cleanup_operations, { ...operation }] }
  const captured = expectedPrepareCapture(reserved, operation, prepareDigest)
  const completed = { ...operation, sha256: prepareDigest, status: 'completed', prepared_at: resolutionNow, completed_at: resolutionNow }
  const report = f.before.takedown_requests.find(r => r.id === f.reportId)
  const resolved = { ...report, status: 'removed', generation_id: source, resolved_by: f.command.adminId,
    resolution_note: f.command.note, resolved_at: resolutionNow }
  expect(result).toEqual({ kind: 'completed', action: 'remove', operation: completed, report: resolved,
    generations: 2, uploads: 1, blocked: true, owners: [{ userId: 'owner', videos: 2 }] })
  const refund = { id: expect.any(String), user_id: 'owner', delta: 10, reason: 'generation_refund', ref_id: 'source',
    idempotency_key: 'generation_refund:source', note: 'content_removed', created_at: resolutionNow }
  const expected = { ...captured,
    users: captured.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
    credit_grants: captured.credit_grants.map(g => g.user_id === 'owner' ? { ...g, remaining: 20 } : g),
    credit_ledger: [...f.before.credit_ledger, refund].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    generations: captured.generations.map(g => g.id === 'source'
      ? { ...g, status: 'failed', refunded: 1, error_code: 'content_removed', error_message: 'Removed after a takedown request',
        completed_at: resolutionNow, output_r2_key: null, share_poster_key: null }
      : g.id === 'finished' ? { ...g, output_r2_key: null, share_poster_key: null } : g),
    media_cleanup_operations: captured.media_cleanup_operations.map(o => o.id === operation.id ? completed : o),
    takedown_requests: captured.takedown_requests.map(r => r.id === f.reportId ? resolved : r),
  }
  const actual = await resolutionSnapshot(f.h)
  actual.credit_ledger.sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key)))
  expect(actual).toEqual(expected)
  expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
    .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
  expect(f.bucket.gets).toEqual(readsHash ? ['uploads/frozen'] : [])
  expect(new Set(f.bucket.deleted)).toEqual(new Set(['uploads/frozen', 'outputs/final', 'outputs/poster']))
  expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
}

/** 未注册的结构合同；只有后继真实Factory注册后才形成领域行为红绿。 */
export function registerTakedownResolutionActionContract(backend: BusinessBackend, factory: ResolutionFactory) {
  describe(`${backend} 下架决议新认领与动作合同`, () => {
    for (const input of ['invalid', null, '', '   '] as const) it(`动作/驳回说明${String(input)}先拒绝，零claim及副作用`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const observed = observeResolution(f)
        const command = { ...f.command, action: 'reject' as const, note: input }
        if (input === 'invalid') Reflect.set(command, 'action', 'invalid')
        expect(await factory(observed.deps)(command)).toEqual({ kind: input === 'invalid' ? 'invalid_action' : 'note_required' })
        expect(observed.calls).toEqual({ claim: 0, capture: 0, identity: 0, fail: 0, history: 0, finish: 0 })
        expect(observed.reads()).toBe(0)
        expect(f.bucket.gets).toEqual([])
        expect(f.bucket.deletes).toEqual([])
        expect(await resolutionSnapshot(f.h)).toEqual(f.before)
      } finally { await f.h.close() }
    })

    it('未认领remove沿举报来源，真实哈希捕获和退款证明先于全部删键，完成后隔离全集保持', async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        expect(await f.dependencies.query.findByReport(f.reportId)).toBeNull()
        const observed = observeResolution(f)
        await assertResolutionRemoved(f, await factory(observed.deps)(f.command))
        expect(observed.calls).toEqual({ claim: 1, capture: 1, identity: 2, fail: 1, history: 0, finish: 1 })
        const firstDelete = observed.events.findIndex(e => e.startsWith('delete:'))
        expect(observed.events.indexOf('refund:committed')).toBeLessThan(firstDelete)
        expect(observed.events.indexOf('identity:failed:1')).toBeLessThan(firstDelete)
        expect(observed.events.at(-1)).toBe('finish')
      } finally { await f.h.close() }
    })

    for (const source of ['source', null] as const) it(`reject真实${source === null ? '无' : '有'}来源，直接finish且零清理`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        await f.addReport('reject', source)
        const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
        const command = { ...f.command, reportId: 'reject', action: 'reject' as const, note: '原驳回说明', generationId: 'isolated' }
        const operation = { ...expectedResolutionOperation(command, source), status: 'completed', completed_at: resolutionNow }
        const report = { ...before.takedown_requests.find(r => r.id === 'reject'), status: 'rejected', generation_id: source,
          resolved_by: command.adminId, resolution_note: command.note, resolved_at: resolutionNow }
        expect(await factory(observed.deps)(command)).toEqual({ kind: 'completed', action: 'reject', operation, report })
        expect(await resolutionSnapshot(f.h)).toEqual({ ...before,
          media_cleanup_operations: [...before.media_cleanup_operations, operation].sort((a, b) => String(a.id).localeCompare(String(b.id))),
          takedown_requests: before.takedown_requests.map(r => r.id === 'reject' ? report : r),
        })
        expect(observed.calls).toEqual({ claim: 1, capture: 0, identity: 0, fail: 0, history: 0, finish: 1 })
        const completed = await resolutionSnapshot(f.h), replay = observeResolution(f)
        expect(await factory(replay.deps)({ ...command, adminId: 'later', note: '后来说明' }))
          .toEqual({ kind: 'existing', operation, report })
        expect(replay.calls).toEqual({ claim: 1, capture: 0, identity: 0, fail: 0, history: 0, finish: 1 })
        expect(await factory(replay.deps)({ ...command, action: 'remove' })).toEqual({ kind: 'conflict' })
        expect(replay.calls).toEqual({ claim: 2, capture: 0, identity: 0, fail: 0, history: 0, finish: 1 })
        expect(await resolutionSnapshot(f.h)).toEqual(completed)
        expect(f.bucket.gets).toEqual([])
        expect(f.bucket.deletes).toEqual([])
      } finally { await f.h.close() }
    })

    for (const kind of ['not_found', 'already_resolved', 'generation_not_found', 'conflict'] as const) {
      it(`原生${kind}原类别返回，不伪造成功或外部动作`, async () => {
        const f = await setupTakedownResolutionFixture(backend)
        try {
          const command = { ...f.command }
          if (kind === 'not_found') command.reportId = 'absent'
          // 明确旧版已处理举报历史，尚无持久计划；不删除新认领计划伪造该分支。
          if (kind === 'already_resolved') await f.h.database.execute(`UPDATE takedown_requests SET status='rejected',
            resolved_by='legacy-admin',resolution_note='旧说明',resolved_at='2035' WHERE id='resolution'`)
          if (kind === 'generation_not_found') command.generationId = 'absent'
          if (kind === 'conflict') {
            await f.reserve()
            command.generationId = 'finished'
          }
          const before = await resolutionSnapshot(f.h), observed = observeResolution(f)
          expect(await factory(observed.deps)(command)).toEqual({ kind })
          expect(observed.calls).toEqual({ claim: 1, capture: 0, identity: 0, fail: 0, history: 0, finish: 0 })
          expect(f.bucket.gets).toEqual([])
          expect(f.bucket.deletes).toEqual([])
          expect(await resolutionSnapshot(f.h)).toEqual(before)
        } finally { await f.h.close() }
      })
    }

    it('remove明确覆盖成片来源，使用实际新认领；沿真实同上传范围仍退款原排队任务', async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const result = await factory(f.dependencies)({ ...f.command, generationId: 'finished' })
        await assertResolutionRemoved(f, result, 'finished')
      } finally { await f.h.close() }
    })

    for (const stage of ['reserved', 'prepared'] as const) it(`existing ${stage}继续完成，后次参数不改原冻结身份`, async () => {
      const f = await setupTakedownResolutionFixture(backend)
      try {
        const claim = await f.reserve()
        expect(claim).toEqual({ kind: 'reserved', operation: expectedResolutionOperation(f.command) })
        if (claim.kind !== 'reserved') throw new Error('Expected native reserve')
        if (stage === 'prepared') await f.dependencies.capture.captureReport({ operationId: claim.operation.id, sha256: prepareDigest, now: resolutionNow })
        const result = await factory(f.dependencies)({ ...f.command, adminId: 'later-admin', note: '后来说明' })
        await assertResolutionRemoved(f, result, 'source', stage === 'reserved')
        const before = await resolutionSnapshot(f.h), gets = [...f.bucket.gets], deletes = [...f.bucket.deletes]
        const observed = observeResolution(f)
        const replay = await factory(observed.deps)({ ...f.command, adminId: 'third', note: '第三说明' })
        if (result.kind !== 'completed') throw new Error('Expected completion')
        expect(replay).toEqual({ kind: 'existing', operation: result.operation, report: result.report })
        expect(observed.calls).toEqual({ claim: 1, capture: 0, identity: 0, fail: 0, history: 0, finish: 1 })
        expect(await factory(observed.deps)({ ...f.command, action: 'reject' })).toEqual({ kind: 'conflict' })
        expect(observed.calls).toEqual({ claim: 2, capture: 0, identity: 0, fail: 0, history: 0, finish: 1 })
        expect(f.bucket.gets).toEqual(gets)
        expect(f.bucket.deletes).toEqual(deletes)
        expect(await resolutionSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })
  })
}
