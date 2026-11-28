import { describe, expect, it } from 'vitest'
import type { CleanupRefundDependencies } from '../../src/server/cleanup-refund'
import type { MediaCleanupFinishStore, MediaCleanupOperationRow, MediaCleanupQueryStore } from '../../src/server/media-cleanup-store'
import type { StorageCapability } from '../../src/server/platform/contracts'
import type { TakedownRow } from '../../src/server/types'
import type { BusinessBackend } from './business-harness'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { setupFinishFixture } from './media-cleanup-finish-fixture'
import { reserveInheritance } from './media-cleanup-inheritance-fixture'
import { setupCleanupExecutorFixture, setupLargeCleanupExecutorFixture, setupInheritedCleanupExecutorFixture,
  cleanupExecutorNative, createCleanupObjectRecorder, executorSnapshot, executorNow,
  refundCleanupFixture, deleteCleanupFixture, type ExecutorHarness } from './media-cleanup-executor-fixture'

type Dependencies = {
  query: MediaCleanupQueryStore
  refund: CleanupRefundDependencies
  finish: MediaCleanupFinishStore
  objects: Pick<StorageCapability, 'delete'>
}
type Result = { operation: MediaCleanupOperationRow; report: TakedownRow | null } & (
  | { kind: 'existing' }
  | { kind: 'completed'; generations: number; uploads: number; blocked: boolean; owners: { userId: string; videos: number }[] }
)
type Factory = (deps: Dependencies) => (operationId: string, now: string) => Promise<Result>
type Fixture = Awaited<ReturnType<typeof setupCleanupExecutorFixture>>

/** 只观察原生能力，不替换数据库结果；原始异常身份和stack供上层传播断言。 */
function observeExecutor(f: Fixture) {
  const calls = { identity: 0, fail: 0, history: 0, finish: 0 }
  const events: string[] = []
  let original: unknown, stack: string | undefined
  /** 依赖失败先记录同一对象再抛出，不降级成成功或其他错误。 */
  async function observe<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      original = error
      stack = error instanceof Error ? error.stack : undefined
      throw error
    }
  }
  const deps: Dependencies = {
    query: {
      findOperation: id => observe(() => f.native.query.findOperation(id)),
      findByReport: id => observe(() => f.native.query.findByReport(id)),
      listTargets: id => observe(() => f.native.query.listTargets(id)),
    },
    refund: {
      identity: { readIdentity(id, userId) {
        calls.identity++
        return observe(() => f.native.refund.identity.readIdentity(id, userId))
      } },
      failure: { async fail(command) {
        calls.fail++
        const result = await observe(() => f.native.refund.failure.fail(command))
        events.push(`refund:${command.generationId}`)
        return result
      } },
      history: { async assertMissingRefund(command) {
        calls.history++
        await observe(() => f.native.refund.history.assertMissingRefund(command))
        events.push(`history:${command.generationId}`)
      } },
    },
    objects: { async delete(key) {
      events.push(`delete:${key}`)
      await observe(() => f.objects.storage.delete(key))
    } },
    finish: { async finishReport(command) {
      calls.finish++
      events.push('finish')
      return observe(() => f.native.finish.finishReport(command))
    } },
  }
  return { deps, calls, events, original: () => original, stack: () => stack }
}

/** 成功只允许领域退款及完成字段变化；隔离对象、冻结目标和其他表精确保持。 */
async function assertCompleted(f: Fixture, result: Result, financialBefore = f.before) {
  expect(result.kind).toBe('completed')
  if (result.kind !== 'completed') throw new Error('Expected completed cleanup')
  const snapshot = await executorSnapshot(f.h)
  const live = f.targets.filter(t => t.captured_live === 1)
  const owners = new Map<string, number>()
  for (const t of f.targets) {
    if (t.kind === 'generation' && t.notify_owner === 1) owners.set(t.user_id, (owners.get(t.user_id) ?? 0) + 1)
  }
  expect(result).toEqual({ kind: 'completed', operation: snapshot.media_cleanup_operations.find(o => o.id === f.operation.id),
    report: snapshot.takedown_requests.find(r => r.id === f.operation.report_id) ?? null,
    generations: live.filter(t => t.kind === 'generation').length, uploads: live.filter(t => t.kind === 'upload').length,
    blocked: Boolean(f.operation.sha256), owners: [...owners].map(([userId, videos]) => ({ userId, videos })) })
  const ids = new Set(f.targets.filter(t => t.kind === 'generation').map(t => t.target_id))
  expect(snapshot.generations).toEqual(financialBefore.generations.map(g => ids.has(String(g.id))
    ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: executorNow } : g))
  expect(snapshot.media_cleanup_targets).toEqual(financialBefore.media_cleanup_targets)
  expect(snapshot.media_cleanup_operations).toEqual(financialBefore.media_cleanup_operations.map(o => o.id === f.operation.id
    ? { ...o, status: 'completed', completed_at: executorNow } : o))
  expect(snapshot.takedown_requests).toEqual(financialBefore.takedown_requests.map(r => r.id === f.operation.report_id
    ? { ...r, status: 'removed', generation_id: f.operation.source_id, resolved_by: f.operation.admin_id,
      resolution_note: f.operation.resolution_note, resolved_at: executorNow } : r))
  for (const table of ['users', 'uploads', 'orders', 'sessions', 'credit_ledger', 'credit_grants', 'credit_allocations',
    'subscriptions', 'deleted_accounts', 'admin_audit', 'email_outbox', 'blocked_media']) {
    expect(snapshot[table]).toEqual(financialBefore[table])
  }
  expect(f.objects.present.size).toBe(0)
  const keys = new Set(f.targets.flatMap(t => [t.r2_key, t.poster_key]).filter(key => key !== null))
  expect(new Set(f.objects.successes)).toEqual(keys)
}

/** 两个真正扣费任务在实际捕获前存在，避免仅一个退款的顺序测试漏掉逐项删物。 */
export async function setupTwoRefundExecutorFixture(backend: BusinessBackend): Promise<Fixture> {
  const h = await setupFinishFixture(backend, 'reject', false)
  try {
    await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
      upload_id,provider,status,created_at,updated_at)
      VALUES ('second','owner','style','short',5,10,'upload','mock','queued','2035','2035')`)
    const debit: LedgerEntry = { userId: 'owner', delta: -10, reason: 'generation', refId: 'second', idempotencyKey: 'generation:second' }
    if (h.d1) await h.d1.batch(ledgerStatements(h.d1, debit))
    else await postPostgresLedger(h.pool!, debit)
    const operation = await reserveInheritance(h, 'two')
    const native = cleanupExecutorNative(h)
    await native.capture.captureReport({ operationId: operation.id, sha256: 'hash', now: executorNow })
    const prepared = await native.query.findOperation(operation.id)
    if (!prepared) throw new Error('Two-refund fixture lost its operation')
    const targets = await native.query.listTargets(operation.id)
    return { h, operation: prepared, targets, native, objects: createCleanupObjectRecorder(targets), before: await executorSnapshot(h) }
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 未注册的共享合同；只有后继真实执行器Factory注册后才形成行为红绿证据。 */
export function registerMediaCleanupExecutorContract(backend: BusinessBackend, factory: Factory) {
  describe(`${backend} prepared清理执行器合同`, () => {
    it('全部真实退款先于首个删除，全部冻结键成功后完成并保持财务及非目标', async () => {
      const f = await setupTwoRefundExecutorFixture(backend)
      try {
        const observed = observeExecutor(f)
        let financial = f.before
        observed.deps.objects = { async delete(key) {
          expect(observed.calls.fail).toBe(2)
          if (f.objects.attempts.length === 0) financial = await executorSnapshot(f.h)
          await f.objects.storage.delete(key)
          observed.events.push(`delete:${key}`)
        } }
        const result = await factory(observed.deps)(f.operation.id, executorNow)
        expect(observed.calls).toEqual({ identity: 4, fail: 2, history: 0, finish: 1 })
        expect(observed.events.at(-1)).toBe('finish')
        expect(observed.events.slice(0, 2)).toEqual(['refund:second', 'refund:source'])
        await assertCompleted(f, result, financial)
      } finally { await f.h.close() }
    })
    for (const invalid of ['missing', 'kind', 'action', 'reserved'] as const) it(`${invalid}拒绝，无退款删除或完成写`, async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        const changes = { missing: null, kind: "kind='retention_upload'", action: "action='reject'", reserved: "status='reserved'" }
        if (changes[invalid]) await f.h.database.execute(`UPDATE media_cleanup_operations SET ${changes[invalid]}`)
        const before = await executorSnapshot(f.h), observed = observeExecutor(f)
        await expect(factory(observed.deps)(invalid === 'missing' ? 'unknown' : f.operation.id, executorNow)).rejects.toThrow()
        expect(observed.calls).toEqual({ identity: 0, fail: 0, history: 0, finish: 0 })
        expect(f.objects.attempts).toEqual([])
        expect(await executorSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })
    it('第51项后历史NULL在任何副作用前拒绝，诊断定位完整目标', async () => {
      const f = await setupLargeCleanupExecutorFixture(backend)
      try {
        expect(f.targets.findIndex(t => t.kind === 'upload')).toBeGreaterThan(50)
        // 显式旧计划边界；不声称当前capture会写NULL。
        await f.h.database.execute("UPDATE media_cleanup_targets SET captured_live=NULL WHERE kind='upload' AND target_id='large-upload'")
        const before = await executorSnapshot(f.h), observed = observeExecutor(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, executorNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        for (const part of [f.operation.id, 'upload', 'large-upload']) expect(String(error)).toContain(part)
        expect(observed.calls).toEqual({ identity: 0, fail: 0, history: 0, finish: 0 })
        expect(f.objects.attempts).toEqual([])
        expect(await executorSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })
    it('超过50全部冻结键均删除，无隐含分页截断', async () => {
      const f = await setupLargeCleanupExecutorFixture(backend)
      try { await assertCompleted(f, await factory(observeExecutor(f).deps)(f.operation.id, executorNow)) }
      finally { await f.h.close() }
    })
    it('真实财务驱动错误原对象stack，全部退款完成前不能删物或finish', async () => {
      const f = await setupTwoRefundExecutorFixture(backend)
      try {
        await f.h.database.execute('ALTER TABLE credit_ledger RENAME TO executor_unavailable_ledger')
        const observed = observeExecutor(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, executorNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(f.objects.attempts).toEqual([])
        expect(observed.calls.finish).toBe(0)
      } finally { await f.h.close() }
    })
    for (const table of ['media_cleanup_operations', 'media_cleanup_targets']) it(`真实${table}查询故障保原对象stack并停止`, async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        await f.h.database.execute(`ALTER TABLE ${table} RENAME TO executor_query_unavailable`)
        const observed = observeExecutor(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, executorNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.stack()).toBeTruthy()
        expect(observed.calls).toEqual({ identity: 0, fail: 0, history: 0, finish: 0 })
        expect(f.objects.attempts).toEqual([])
      } finally { await f.h.close() }
    })
    it('后一个退款资格损坏不掩盖已提交退款，零物理删除', async () => {
      const f = await setupTwoRefundExecutorFixture(backend)
      try {
        // 边界损坏不是健康writer；按实际排序second先完成，source随后拒绝。
        await f.h.database.execute("UPDATE generations SET status='succeeded' WHERE id='source'")
        const observed = observeExecutor(f)
        await expect(factory(observed.deps)(f.operation.id, executorNow)).rejects.toThrow()
        expect(await f.h.database.first("SELECT status,refunded FROM generations WHERE id='second'"))
          .toEqual({ status: 'failed', refunded: 1 })
        expect(f.objects.attempts).toEqual([])
        expect(observed.calls.finish).toBe(0)
      } finally { await f.h.close() }
    })
    it('真实DELETE后的history驱动错误不能当已退款跳过，保原异常', async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        const target = f.targets.find(t => t.refund_required === 1)
        if (!target) throw new Error('Missing history target')
        await refundCleanupFixture(f.h, target)
        await deleteCleanupFixture(f.h, target)
        await f.h.database.execute('ALTER TABLE credit_ledger RENAME TO executor_unavailable_ledger')
        const observed = observeExecutor(f)
        const error: unknown = await factory(observed.deps)(f.operation.id, executorNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(observed.calls.history).toBe(1)
        expect(observed.calls.finish).toBe(0)
        expect(f.objects.attempts).toEqual([])
      } finally { await f.h.close() }
    })
    it('对象部分失败保原错不finish，真实重试不重复金融入账', async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        const error = new Error('external object failure'), stack = error.stack
        f.objects.fail('outputs/poster', error)
        const observed = observeExecutor(f), execute = factory(observed.deps)
        await expect(execute(f.operation.id, executorNow)).rejects.toBe(error)
        expect(error.stack).toBe(stack)
        expect(observed.calls.finish).toBe(0)
        const financial = await executorSnapshot(f.h)
        f.objects.recover('outputs/poster')
        await assertCompleted(f, await execute(f.operation.id, executorNow), financial)
      } finally { await f.h.close() }
    })
    it('A部分失败、真实source DELETE后B零live仍清全部借来键并通过history', async () => {
      const f = await setupInheritedCleanupExecutorFixture(backend)
      try {
        const error = new Error('A storage interrupted')
        f.objects.fail('outputs/poster', error)
        await expect(factory(observeExecutor(f).deps)(f.operation.id, executorNow)).rejects.toBe(error)
        const target = f.targets.find(t => t.refund_required === 1)
        if (!target) throw new Error('Missing financial target')
        await deleteCleanupFixture(f.h, target)
        const b = await f.captureSuccessor(), observed = observeExecutor(b)
        f.objects.recover('outputs/poster')
        const result = await factory(observed.deps)(b.operation.id, executorNow)
        expect(result).toMatchObject({ kind: 'completed', generations: 0, uploads: 0, owners: [] })
        expect(observed.calls.history).toBe(1)
        expect(observed.calls.fail).toBe(0)
        await assertCompleted(b, result)
        expect((await f.native.query.findOperation(f.operation.id))?.status).toBe('prepared')
      } finally { await f.h.close() }
    })
    it('借来live0仍真实退款，B无作者而A随后完成保留原作者责任', async () => {
      const f = await setupInheritedCleanupExecutorFixture(backend)
      try {
        const b = await f.captureSuccessor(), observed = observeExecutor(b)
        let financial = b.before
        observed.deps.objects = { async delete(key) {
          expect(observed.calls.fail).toBe(1)
          if (b.objects.attempts.length === 0) financial = await executorSnapshot(b.h)
          await b.objects.storage.delete(key)
        } }
        const result = await factory(observed.deps)(b.operation.id, executorNow)
        expect(result).toMatchObject({ kind: 'completed', generations: 0, uploads: 0, owners: [] })
        await assertCompleted(b, result, financial)
        const beforeA = await executorSnapshot(f.h)
        const completedA = await factory(observeExecutor(f).deps)(f.operation.id, executorNow)
        expect(completedA).toMatchObject({ kind: 'completed', owners: [{ userId: 'owner', videos: 2 }] })
        await assertCompleted(f, completedA, beforeA)
      } finally { await f.h.close() }
    })
    it('真实缺上传来源fallback仍删除冻结key，首次upload计数为0，缺report不编造', async () => {
      const h = await setupFinishFixture(backend, 'reject', false)
      try {
        const operation = await reserveInheritance(h, 'fallback')
        await h.database.execute("DELETE FROM uploads WHERE id='upload'")
        const native = cleanupExecutorNative(h)
        const prepared = await native.capture.captureReport({ operationId: operation.id, sha256: 'hash', now: executorNow })
        const f = { h, operation: prepared.operation, targets: prepared.targets, native,
          objects: createCleanupObjectRecorder(prepared.targets), before: await executorSnapshot(h) }
        await h.database.execute("DELETE FROM takedown_requests WHERE id='fallback'")
        const target = f.targets.find(t => t.target_id === 'source')
        if (!target) throw new Error('Missing fallback source')
        await refundCleanupFixture(h, target)
        const financial = await executorSnapshot(h)
        const result = await factory(observeExecutor(f).deps)(operation.id, executorNow)
        expect(result).toMatchObject({ kind: 'completed', uploads: 0, report: null })
        expect(f.objects.successes).toContain('uploads/original')
        await assertCompleted(f, result, financial)
      } finally { await h.close() }
    })
    it('完成后的NULL历史和缺report只existing重放，不重新推断统计或副作用', async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        const first = await factory(observeExecutor(f).deps)(f.operation.id, executorNow)
        await f.h.database.execute('UPDATE media_cleanup_targets SET captured_live=NULL')
        await f.h.database.execute('DELETE FROM takedown_requests')
        const before = await executorSnapshot(f.h), observed = observeExecutor(f), attempts = [...f.objects.attempts]
        expect(await factory(observed.deps)(f.operation.id, '2099')).toEqual({ kind: 'existing', operation: first.operation, report: null })
        expect(observed.calls.fail + observed.calls.history + observed.calls.identity).toBe(0)
        expect(f.objects.attempts).toEqual(attempts)
        expect(await executorSnapshot(f.h)).toEqual(before)
      } finally { await f.h.close() }
    })
    it('prepared读取后真实其他完成赢家使finish existing，不返回首次结果', async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        const observed = observeExecutor(f)
        observed.deps.finish = { async finishReport(command) {
          await f.native.finish.finishReport(command)
          return f.native.finish.finishReport(command)
        } }
        const result = await factory(observed.deps)(f.operation.id, executorNow)
        expect(result).toEqual({ kind: 'existing', operation: await f.native.query.findOperation(f.operation.id), report:
          await f.h.database.first<TakedownRow>("SELECT * FROM takedown_requests WHERE id='report'") })
      } finally { await f.h.close() }
    })
    for (const kind of ['check', 'unique'] as const) it(`真实finish尾${kind}保原错，删除成功不冒称财务回滚，重试可完成`, async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        await installExecutorTail(f.h, backend, kind)
        const observed = observeExecutor(f), execute = factory(observed.deps)
        const error: unknown = await execute(f.operation.id, executorNow).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        expect(error).toBe(observed.original())
        expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
        expect(String(error)).toContain(kind === 'check' ? 'executor_tail_check' : backend === 'd1' ? 'executor_tail.marker' : 'executor_tail_marker_key')
        expect(f.objects.present.size).toBe(0)
        expect((await f.native.query.findOperation(f.operation.id))?.status).toBe('prepared')
        const financial = await executorSnapshot(f.h)
        await f.h.database.execute(backend === 'd1' ? 'DROP TRIGGER executor_tail' : 'DROP TRIGGER executor_tail ON media_cleanup_operations')
        await assertCompleted(f, await execute(f.operation.id, executorNow), financial)
      } finally { await f.h.close() }
    })
    it('明确空key边界仍删除空串，NULL不同；notify不附加live过滤', async () => {
      const f = await setupCleanupExecutorFixture(backend)
      try {
        // 历史边界模拟同步合法当前键；不声称现writer自然产出空键或此通知归属组合。
        await f.h.database.execute("UPDATE generations SET output_r2_key='',share_poster_key='' WHERE id='finished'")
        await f.h.database.execute("UPDATE media_cleanup_targets SET r2_key='',poster_key='',captured_live=0 WHERE target_id='finished'")
        f.targets = await f.native.query.listTargets(f.operation.id)
        f.objects = createCleanupObjectRecorder(f.targets)
        f.before = await executorSnapshot(f.h)
        const source = f.targets.find(t => t.target_id === 'source')
        if (!source) throw new Error('Missing source target')
        await refundCleanupFixture(f.h, source)
        const financial = await executorSnapshot(f.h)
        const result = await factory(observeExecutor(f).deps)(f.operation.id, executorNow)
        expect(result).toMatchObject({ kind: 'completed', generations: 1, owners: [{ userId: 'owner', videos: 2 }] })
        expect(f.objects.successes).toContain('')
        await assertCompleted(f, result, financial)
      } finally { await f.h.close() }
    })
  })
}

/** 真命名CHECK/UNIQUE在完成UPDATE尾部触发，不用伪抛错代替驱动异常。 */
async function installExecutorTail(h: ExecutorHarness, backend: BusinessBackend, kind: 'check' | 'unique') {
  await h.database.execute('CREATE TABLE executor_tail(ok INTEGER CONSTRAINT executor_tail_check CHECK(ok=1), marker TEXT UNIQUE)')
  if (kind === 'unique') await h.database.execute("INSERT INTO executor_tail VALUES (1,'duplicate')")
  const body = `INSERT INTO executor_tail VALUES (${kind === 'check' ? 0 : 1},'duplicate');`
  if (backend === 'd1') await h.database.execute(`CREATE TRIGGER executor_tail AFTER UPDATE ON media_cleanup_operations BEGIN ${body} END`)
  else {
    await h.database.execute(`CREATE FUNCTION executor_tail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`)
    await h.database.execute('CREATE TRIGGER executor_tail AFTER UPDATE ON media_cleanup_operations FOR EACH ROW EXECUTE FUNCTION executor_tail()')
  }
}
