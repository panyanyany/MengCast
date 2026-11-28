import { describe, expect, it } from 'vitest'
import { executeMediaCleanup, type MediaCleanupExecutorDependencies, type MediaCleanupExecutionResult } from '../../src/server/media-cleanup-executor'
import { setupInheritedCleanupExecutorFixture, executorSnapshot, executorNow, deleteCleanupFixture } from './media-cleanup-executor-fixture'

type Fixture = Awaited<ReturnType<typeof setupInheritedCleanupExecutorFixture>>
type Snapshot = Awaited<ReturnType<typeof executorSnapshot>>
type Task = Promise<MediaCleanupExecutionResult>

/** 门只停在外部Storage调用；退款、原生事务及SQL均已实际执行，不模拟数据库等待。 */
function objectGate(f: Fixture) {
  let release: () => void = () => {}, reached: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { reached = resolve })
  let first = true
  const events: string[] = []
  const deps: MediaCleanupExecutorDependencies = { ...f.native, objects: { async delete(key) {
    if (first) {
      first = false
      events.push('A:objects-entered')
      reached()
      await gate
      events.push('A:objects-released')
    }
    await f.objects.storage.delete(key)
  } } }
  return { deps, events, release,
    /** 若执行器未到外部调用已结束，直接失败，避免单等门掩盖原始错误。 */
    async wait(task: Task) {
      await Promise.race([entered, task.then(() => { throw new Error('Executor missed object boundary') })])
    },
  }
}

/** 独立列出唯一真实退款允许变化；随机流水id只匹配格式，其他字段完全约束。 */
function refunded(before: Snapshot): Snapshot {
  return { ...before,
    users: before.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
    credit_grants: before.credit_grants.map(g => g.user_id === 'owner' ? { ...g, remaining: 20 } : g),
    credit_ledger: expect.arrayContaining([...before.credit_ledger, {
      id: expect.any(String), user_id: 'owner', delta: 10, reason: 'generation_refund', ref_id: 'source',
      idempotency_key: 'generation_refund:source', note: 'content_removed', created_at: executorNow,
    }]),
    generations: before.generations.map(g => g.id === 'source' ? { ...g, status: 'failed', refunded: 1,
      error_code: 'content_removed', error_message: 'Removed after a takedown request',
      completed_at: executorNow, updated_at: executorNow } : g),
  }
}

/** 收尾只允许本操作、对应举报及冻结目标当前键发生变化；其余十六表保持。 */
function finished(before: Snapshot, operationId: string): Snapshot {
  const operation = before.media_cleanup_operations.find(o => o.id === operationId)
  if (!operation) throw new Error('Missing independently captured operation')
  const ids = new Set(before.media_cleanup_targets.filter(t => t.operation_id === operationId && t.kind === 'generation').map(t => t.target_id))
  return { ...before,
    generations: before.generations.map(g => ids.has(g.id)
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: executorNow } : g),
    media_cleanup_operations: before.media_cleanup_operations.map(o => o.id === operationId
      ? { ...o, status: 'completed', completed_at: executorNow } : o),
    takedown_requests: before.takedown_requests.map(r => r.id === operation.report_id ? { ...r, status: 'removed',
      generation_id: operation.source_id, resolved_by: operation.admin_id, resolution_note: operation.resolution_note,
      resolved_at: executorNow } : r),
  }
}

/** 后继捕获只追加自己的计划及举报；原计划、冻结目标和原举报逐行保留。 */
function inherited(before: Snapshot, after: Snapshot, operationId: string) {
  expect(after.media_cleanup_operations.filter(o => o.id !== operationId)).toEqual(before.media_cleanup_operations)
  expect(after.media_cleanup_targets.filter(t => t.operation_id !== operationId)).toEqual(before.media_cleanup_targets)
  expect(after.takedown_requests.filter(r => r.id !== 'b')).toEqual(before.takedown_requests)
  for (const table of Object.keys(before).filter(t => !['media_cleanup_operations', 'media_cleanup_targets', 'takedown_requests'].includes(t))) {
    expect(after[table]).toEqual(before[table])
  }
}

/** 仅记录真实原生身份和失败调用；不替换行、退款结果或证明能力。 */
function observedRefund(f: Fixture) {
  const calls = { identity: 0, fail: 0 }
  const deps: MediaCleanupExecutorDependencies = { ...f.native, objects: f.objects.storage,
    refund: { ...f.native.refund,
      identity: { async readIdentity(id, userId) {
        calls.identity++
        return f.native.refund.identity.readIdentity(id, userId)
      } },
      failure: { async fail(command) {
        calls.fail++
        return f.native.refund.failure.fail(command)
      } },
    },
  }
  return { deps, calls }
}

/** 精确退款一笔及三账一致，额外随机id流水不能被arrayContaining漏过。 */
function finance(snapshot: Snapshot, before: Snapshot) {
  expect(snapshot.credit_ledger).toHaveLength(before.credit_ledger.length + 1)
  expect(snapshot.credit_ledger.filter(l => l.idempotency_key === 'generation_refund:source')).toHaveLength(1)
  expect(snapshot.credit_allocations).toEqual(before.credit_allocations)
  for (const user of snapshot.users) {
    const balance = Number(user.credits)
    expect(snapshot.credit_ledger.filter(l => l.user_id === user.id).reduce((sum, l) => sum + Number(l.delta), 0)).toBe(balance)
    expect(snapshot.credit_grants.filter(g => g.user_id === user.id).reduce((sum, g) => sum + Number(g.remaining), 0)).toBe(balance)
  }
}

/** 本夹具原计划首次责任固定；后继借来目标不获取作者责任或首次计数。 */
function completion(result: MediaCleanupExecutionResult, original: boolean) {
  expect(result).toMatchObject({ kind: 'completed', generations: original ? 2 : 0, uploads: original ? 1 : 0,
    blocked: true, owners: original ? [{ userId: 'owner', videos: 2 }] : [] })
}

/** 每个实际冻结非NULL键最终都删除；重试与另一执行器只允许幂等重复删除。 */
function deleted(f: Fixture) {
  expect(f.objects.present.size).toBe(0)
  expect(new Set(f.objects.successes)).toEqual(new Set(f.targets.flatMap(t => [t.r2_key, t.poster_key]).filter(k => k !== null)))
}

/** completed重放必须全表及对象调用均零变化；不将返回结果当领域快照期望。 */
async function replay(f: Fixture, operationId: string) {
  const before = await executorSnapshot(f.h), attempts = [...f.objects.attempts]
  const result = await executeMediaCleanup({ ...f.native, objects: f.objects.storage }, operationId, '2099')
  expect(result.kind).toBe('existing')
  expect(Object.keys(result).sort()).toEqual(['kind', 'operation', 'report'])
  expect(await executorSnapshot(f.h)).toEqual(before)
  expect(f.objects.attempts).toEqual(attempts)
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} 执行器真实竞争与外部边界`, () => {
  it('同操作第二执行器在第一Storage门关闭时完成，只有一个赢家且稳定退款不重复', async () => {
    const f = await setupInheritedCleanupExecutorFixture(backend), gate = objectGate(f)
    let first: Task | undefined, second: Task | undefined
    try {
      first = executeMediaCleanup(gate.deps, f.operation.id, executorNow)
      await gate.wait(first)
      const financial = await executorSnapshot(f.h)
      expect(financial).toEqual(refunded(f.before))
      finance(financial, f.before)
      expect(f.objects.attempts).toEqual([])
      const observed = observedRefund(f)
      second = executeMediaCleanup(observed.deps, f.operation.id, executorNow)
      const winner = await second
      expect(observed.calls).toEqual({ identity: 2, fail: 1 })
      gate.events.push('B:committed')
      completion(winner, true)
      // 真实第二原生finish已提交，而第一外部调用仍未解门；不是Promise未完成充当锁证据。
      expect(gate.events).toEqual(['A:objects-entered', 'B:committed'])
      expect(await executorSnapshot(f.h)).toEqual(finished(financial, f.operation.id))
      gate.release()
      const existing = await first
      expect(existing).toEqual({ kind: 'existing', operation: winner.operation, report: winner.report })
      expect([winner, existing].filter(r => r.kind === 'completed')).toHaveLength(1)
      expect(gate.events).toEqual(['A:objects-entered', 'B:committed', 'A:objects-released'])
      expect(await executorSnapshot(f.h)).toEqual(finished(financial, f.operation.id))
      finance(await executorSnapshot(f.h), f.before)
      deleted(f)
      await replay(f, f.operation.id)
    } finally {
      gate.release()
      await Promise.allSettled([first, second])
      await f.h.close()
    }
  })

  it('A对象调用未返回时B真实认领捕获继承并完成，A随后独立完成且保留作者责任', async () => {
    const f = await setupInheritedCleanupExecutorFixture(backend), gate = objectGate(f)
    let first: Task | undefined, second: Task | undefined
    try {
      first = executeMediaCleanup(gate.deps, f.operation.id, executorNow)
      await gate.wait(first)
      const financial = await executorSnapshot(f.h)
      expect(financial).toEqual(refunded(f.before))
      const b = await f.captureSuccessor()
      expect(b.objects).toBe(f.objects)
      expect(b.targets).toEqual(f.targets.map(t => ({ ...t, operation_id: b.operation.id, captured_live: 0, notify_owner: 0 })))
      expect(b.before.media_cleanup_operations.find(o => o.id === f.operation.id)?.status).toBe('prepared')
      // 原生B认领/捕获已提交，原A所有业务及财务行没有被借用过程改写。
      inherited(financial, b.before, b.operation.id)
      second = executeMediaCleanup({ ...b.native, objects: b.objects.storage }, b.operation.id, executorNow)
      completion(await second, false)
      gate.events.push('B:committed')
      expect(gate.events).toEqual(['A:objects-entered', 'B:committed'])
      const afterB = finished(b.before, b.operation.id)
      expect(await executorSnapshot(f.h)).toEqual(afterB)
      gate.release()
      completion(await first, true)
      expect(await executorSnapshot(f.h)).toEqual(finished(afterB, f.operation.id))
      finance(await executorSnapshot(f.h), f.before)
      deleted(f)
      await replay(f, b.operation.id)
      await replay(f, f.operation.id)
    } finally {
      gate.release()
      await Promise.allSettled([first, second])
      await f.h.close()
    }
  })

  it('A部分物理失败后真实终态DELETE，B及A恢复都走原生缺行history且保留独立完成责任', async () => {
    const f = await setupInheritedCleanupExecutorFixture(backend)
    const error = new Error('controlled Storage interruption'), stack = error.stack
    let histories = 0
    try {
      f.objects.fail('outputs/poster', error)
      await expect(executeMediaCleanup({ ...f.native, objects: f.objects.storage }, f.operation.id, executorNow)).rejects.toBe(error)
      expect(error.stack).toBe(stack)
      expect(f.objects.successes).toEqual(['outputs/final'])
      expect(await executorSnapshot(f.h)).toEqual(refunded(f.before))
      const target = f.targets.find(t => t.target_id === 'source')
      if (!target) throw new Error('Missing captured source')
      const financial = await executorSnapshot(f.h)
      await deleteCleanupFixture(f.h, target)
      const removed = { ...financial, generations: financial.generations.filter(g => g.id !== 'source') }
      expect(await executorSnapshot(f.h)).toEqual(removed)
      const b = await f.captureSuccessor()
      expect(b.objects).toBe(f.objects)
      expect(b.objects.present.has('outputs/final')).toBe(false)
      expect(b.targets).toEqual(f.targets.map(t => ({ ...t, operation_id: b.operation.id, captured_live: 0, notify_owner: 0 })))
      inherited(removed, b.before, b.operation.id)
      f.objects.recover('outputs/poster')
      const deps: MediaCleanupExecutorDependencies = { ...f.native, objects: f.objects.storage,
        refund: { ...f.native.refund, history: { async assertMissingRefund(command) {
          await f.native.refund.history.assertMissingRefund(command)
          histories++
        } } } }
      completion(await executeMediaCleanup(deps, b.operation.id, executorNow), false)
      expect(histories).toBe(1)
      const afterB = finished(b.before, b.operation.id)
      expect(await executorSnapshot(f.h)).toEqual(afterB)
      expect(afterB.media_cleanup_operations.find(o => o.id === f.operation.id)?.status).toBe('prepared')
      completion(await executeMediaCleanup(deps, f.operation.id, executorNow), true)
      expect(histories).toBe(2)
      expect(await executorSnapshot(f.h)).toEqual(finished(afterB, f.operation.id))
      finance(await executorSnapshot(f.h), f.before)
      deleted(f)
      await replay(f, b.operation.id)
      await replay(f, f.operation.id)
    } finally { await f.h.close() }
  })
})
