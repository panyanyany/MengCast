import { describe, expect, it } from 'vitest'
import { resolveTakedown, type TakedownResolutionResult } from '../../src/server/takedown-resolution'
import { setupTakedownResolutionFixture, resolutionSnapshot, resolutionNow, prepareDigest, expectedPrepareCapture } from './takedown-resolution-fixture'
import { expectedResolutionOperation, observeResolution } from './takedown-resolution-action-contract'

type Fixture = Awaited<ReturnType<typeof setupTakedownResolutionFixture>>
type Snapshot = Awaited<ReturnType<typeof resolutionSnapshot>>
type Task = Promise<TakedownResolutionResult>
type Stage = 'reserved' | 'prepared' | 'completed'

/** 只观察各调用传给实际原生能力的参数及结果，不替换SQL或持久行。 */
function observe(f: Fixture) {
  const observed = observeResolution(f)
  const hashes: Array<string | null> = []
  const refunds: boolean[] = []
  const capture = observed.deps.capture.captureReport
  const fail = observed.deps.refund.failure.fail
  observed.deps.capture = { async captureReport(command) {
    hashes.push(command.sha256)
    return capture(command)
  } }
  observed.deps.refund.failure = { async fail(command) {
    const result = await fail(command)
    refunds.push(result)
    return result
  } }
  return { ...observed, hashes, refunds }
}

/** 独立推导唯一计划、捕获、原路退款和完成允许变化；随机流水仅放宽ID。 */
function expectedState(f: Fixture, stage: Stage): Snapshot {
  const operation = expectedResolutionOperation(f.command)
  const reserved = { ...f.before, media_cleanup_operations: [...f.before.media_cleanup_operations, { ...operation }] }
  if (stage === 'reserved') return reserved
  const captured = expectedPrepareCapture(reserved, operation, prepareDigest)
  const refunded: Snapshot = { ...captured,
    users: captured.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
    credit_grants: captured.credit_grants.map(g => g.user_id === 'owner' ? { ...g, remaining: 20 } : g),
    credit_ledger: [...captured.credit_ledger, { id: expect.any(String), user_id: 'owner', delta: 10,
      reason: 'generation_refund', ref_id: 'source', idempotency_key: 'generation_refund:source',
      note: 'content_removed', created_at: resolutionNow }],
    generations: captured.generations.map(g => g.id === 'source' ? { ...g, status: 'failed', refunded: 1,
      error_code: 'content_removed', error_message: 'Removed after a takedown request', completed_at: resolutionNow } : g),
  }
  if (stage === 'prepared') return refunded
  return { ...refunded,
    media_cleanup_operations: refunded.media_cleanup_operations.map(o => o.id === operation.id
      ? { ...o, status: 'completed', completed_at: resolutionNow } : o),
    takedown_requests: refunded.takedown_requests.map(r => r.id === f.reportId ? { ...r, status: 'removed',
      generation_id: 'source', resolved_by: f.command.adminId, resolution_note: f.command.note, resolved_at: resolutionNow } : r),
    generations: refunded.generations.map(g => ['source', 'finished'].includes(String(g.id))
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: resolutionNow } : g),
  }
}

/** 只对随机ID流水按稳定业务键排序；不删除或忽略任何表行及字段。 */
function ordered(snapshot: Snapshot): Snapshot {
  return { ...snapshot, credit_ledger: [...snapshot.credit_ledger]
    .sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))) }
}

/** 每个外部边界及最终状态均核对独立十六表，而非用actual返回行自证。 */
async function assertState(f: Fixture, stage: Stage) {
  expect(ordered(await resolutionSnapshot(f.h))).toEqual(ordered(expectedState(f, stage)))
}

/** 金融稳定键只能一笔；余额、流水和批次同时一致，隔离账户也须保持。 */
async function assertFinance(f: Fixture) {
  const snapshot = await resolutionSnapshot(f.h)
  expect(snapshot.credit_ledger).toHaveLength(f.before.credit_ledger.length + 1)
  expect(snapshot.credit_ledger.filter(l => l.idempotency_key === 'generation_refund:source')).toHaveLength(1)
  for (const user of snapshot.users) {
    expect(snapshot.credit_ledger.filter(l => l.user_id === user.id).reduce((sum, l) => sum + Number(l.delta), 0)).toBe(user.credits)
    expect(snapshot.credit_grants.filter(g => g.user_id === user.id).reduce((sum, g) => sum + Number(g.remaining), 0)).toBe(user.credits)
  }
}

/** 只允许冻结的全部非NULL键删除，重复幂等删除合法，非目标物理全集保持。 */
function assertObjects(f: Fixture) {
  const expected = expectedState(f, 'completed')
  const keys = expected.media_cleanup_targets.filter(t => t.operation_id === 'report:resolution')
    .flatMap(t => [t.r2_key, t.poster_key]).filter(key => key !== null)
  expect(new Set(f.bucket.deleted)).toEqual(new Set(keys))
  expect(new Set(f.bucket.deletes)).toEqual(new Set(keys))
  expect(f.bucket.present).toEqual(new Set(['uploads/isolated', 'outputs/isolated', 'posters/isolated']))
}

/** 返回的计划和举报也来自独立期望；只有第二实际完成调用拥有首次统计。 */
function assertResult(f: Fixture, result: TakedownResolutionResult, kind: 'completed' | 'existing') {
  const expected = expectedState(f, 'completed')
  const final = { operation: expected.media_cleanup_operations.find(o => o.id === 'report:resolution'),
    report: expected.takedown_requests.find(r => r.id === f.reportId) }
  expect(result).toEqual(kind === 'existing' ? { kind, ...final } : { kind, ...final, action: 'remove',
    generations: 2, uploads: 1, blocked: true, owners: [{ userId: 'owner', videos: 2 }] })
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 决议同举报外部边界并发`, () => {
  for (const phase of ['get', 'delete'] as const) it(`${phase}首调用暂停，第二实际提交完成后首调用只重放existing`, async () => {
    const f = await setupTakedownResolutionFixture(backend)
    const gate = phase === 'get' ? f.bucket.pauseGet() : f.bucket.pauseDelete()
    const firstObserved = observe(f), secondObserved = observe(f)
    const events: string[] = []
    let first: Task | undefined, second: Task | undefined
    try {
      first = resolveTakedown(firstObserved.deps, f.command)
      await Promise.race([gate.reached, first.then(() => { throw new Error('First resolution missed the external boundary') })])
      events.push(`first:${phase}:paused`)
      await assertState(f, phase === 'get' ? 'reserved' : 'prepared')
      expect(f.bucket.present).toEqual(new Set(['uploads/frozen', 'outputs/final', 'outputs/poster',
        'uploads/isolated', 'outputs/isolated', 'posters/isolated']))
      expect(f.bucket.deleted).toEqual([])
      expect(firstObserved.calls.finish).toBe(0)
      expect(firstObserved.refunds).toEqual(phase === 'get' ? [] : [true])
      // 同一真实bucket下一调用不被首门阻塞，原生事务和完成写必须在release之前实际提交。
      second = resolveTakedown(secondObserved.deps, { ...f.command, generationId: 'source', adminId: 'later-admin', note: '后来说明' })
      const winner = await second
      events.push('second:completed')
      assertResult(f, winner, 'completed')
      await assertState(f, 'completed')
      await assertFinance(f)
      assertObjects(f)
      expect(secondObserved.calls).toEqual({ claim: 1, capture: phase === 'get' ? 1 : 0,
        identity: 2, fail: 1, history: 0, finish: 1 })
      expect(secondObserved.refunds).toEqual(phase === 'get' ? [true] : [false])
      expect(events).toEqual([`first:${phase}:paused`, 'second:completed'])
      gate.release()
      events.push(`first:${phase}:released`)
      const replay = await first
      events.push('first:existing')
      assertResult(f, replay, 'existing')
      expect(Object.keys(replay).sort()).toEqual(['kind', 'operation', 'report'])
      expect([winner, replay].filter(r => r.kind === 'completed')).toHaveLength(1)
      expect([winner, replay].filter(r => r.kind === 'existing')).toHaveLength(1)
      expect(firstObserved.calls).toEqual({ claim: 1, capture: 1, identity: phase === 'get' ? 0 : 2,
        fail: phase === 'get' ? 0 : 1, history: 0, finish: 1 })
      // get首门放行时对象已实际删除：NULL摘要只能重放已completed计划，不能覆盖已冻结hash。
      expect(firstObserved.hashes).toEqual([phase === 'get' ? null : prepareDigest])
      expect(secondObserved.hashes).toEqual(phase === 'get' ? [prepareDigest] : [])
      expect(f.bucket.gets).toEqual(phase === 'get' ? ['uploads/frozen', 'uploads/frozen'] : ['uploads/frozen'])
      await assertState(f, 'completed')
      await assertFinance(f)
      assertObjects(f)
      expect(events).toEqual([`first:${phase}:paused`, 'second:completed', `first:${phase}:released`, 'first:existing'])
    } finally {
      gate.release()
      await Promise.allSettled([first, second])
      await f.h.close()
    }
  })
})
