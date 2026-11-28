import { expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { finishCommand, finishSnapshot, setupFinishFixture, type FinishHarness } from './media-cleanup-finish-fixture'

type Snapshot = Awaited<ReturnType<typeof finishSnapshot>>
type Action = (client: PoolClient) => Promise<unknown>

/** 只拦实际事务结束边界；驱动行、SQL与错误不替换，release仍记录本次归还。 */
function connection(client: PoolClient, boundary?: { sql: 'COMMIT' | 'ROLLBACK'; wait(): Promise<void> }) {
  let released = 0
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'release') return () => { released++ }
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === boundary?.sql) await boundary.wait()
      return target.query(sql, parameters)
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { client: proxy, released: () => released }
}

/** 实际PID依赖证明锁等待；事务提前结束或观测不到依赖均明确失败。 */
async function blocked(h: FinishHarness, waiter: number, holder: number, task: Promise<unknown>) {
  let stop = false
  const observation = (async () => {
    for (let i = 0; i < 100 && !stop; i++) {
      if ((await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])).rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!stop) throw new Error('Expected real finish PostgreSQL lock wait')
  })()
  try {
    await Promise.race([observation, task.then(() => { throw new Error('Transaction ended before observed wait') })])
  } finally { stop = true }
}

/** 首事务停在真实提交或回滚前，确认第二连接等待后放行；失败收尾先解门再等任务。 */
async function compete(h: FinishHarness, first: Action, second: Action,
  boundary: 'COMMIT' | 'ROLLBACK' = 'COMMIT', beforeRelease?: () => Promise<void>) {
  const a = await h.pool!.connect(), b = await h.pool!.connect()
  let release: () => void = () => {}, reached: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const atBoundary = new Promise<void>(resolve => { reached = resolve })
  const firstConnection = connection(a, { sql: boundary, async wait() { reached(); await gate } })
  const secondConnection = connection(b)
  let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
  try {
    const holder = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const waiter = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    firstTask = first(firstConnection.client).catch((error: unknown) => error)
    await Promise.race([atBoundary, firstTask.then(() => { throw new Error('First transaction missed boundary') })])
    secondTask = second(secondConnection.client).catch((error: unknown) => error)
    await blocked(h, waiter, holder, secondTask)
    await beforeRelease?.()
    release()
    const results = await Promise.all([firstTask, secondTask])
    expect(firstConnection.released()).toBe(1)
    expect(secondConnection.released()).toBe(1)
    return results
  } finally {
    release()
    await Promise.allSettled([firstTask, secondTask])
    a.release()
    b.release()
  }
}

/** 本能力只更新目标键和修改时间；冻结计划、举报及所有非目标全行精确比较。 */
function finished(before: Snapshot): Snapshot {
  const op = before.media_cleanup_operations[0]
  const targets = new Set(before.media_cleanup_targets.filter(t => t.kind === 'generation').map(t => t.target_id))
  return { ...before,
    media_cleanup_operations: [{ ...op, status: 'completed', completed_at: finishCommand.now }],
    takedown_requests: before.takedown_requests.map(r => ({ ...r, status: 'removed', generation_id: op.source_id,
      resolved_by: op.admin_id, resolution_note: op.resolution_note, resolved_at: finishCommand.now })),
    generations: before.generations.map(g => targets.has(g.id)
      ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: finishCommand.now } : g),
  }
}

/** 余额、流水与批次剩余同值；扣费分配保持原历史，不直接构造退款标志。 */
async function finance(h: FinishHarness, balance: number, allocations: Snapshot['credit_allocations']) {
  const snapshot = await finishSnapshot(h)
  expect(snapshot.users.find(u => u.id === 'owner')?.credits).toBe(balance)
  expect(snapshot.credit_ledger.filter(l => l.user_id === 'owner').reduce((sum, l) => sum + Number(l.delta), 0)).toBe(balance)
  expect(snapshot.credit_grants.filter(g => g.user_id === 'owner').reduce((sum, g) => sum + Number(g.remaining), 0)).toBe(balance)
  expect(snapshot.credit_allocations).toEqual(allocations)
}

/** 所有动作均调用原生存储，只有专用连接生命周期由测试观测。 */
const finish: Action = client => createPostgresMediaCleanupFinishStore({ connect: async () => client }).finishReport(finishCommand)
const refund: Action = client => createPostgresGenerationFailureStore({ connect: async () => client }).fail({
  generationId: 'source', code: 'content_removed', message: 'Removed', now: '2035-01-02T00:00:00.000Z',
})

it('同操作两次finish真实等待，仅首个完成且第二个保留首时间与举报，全表只改变约定字段', async () => {
  const h = await setupFinishFixture('postgres')
  try {
    const before = await finishSnapshot(h)
    const [first, second] = await compete(h, finish, client => createPostgresMediaCleanupFinishStore({
      connect: async () => client,
    }).finishReport({ ...finishCommand, now: '2099' }))
    const expected = finished(before)
    expect(first).toEqual({ kind: 'completed', operation: expected.media_cleanup_operations[0], report: expected.takedown_requests[0] })
    expect(second).toEqual({ ...(first as object), kind: 'existing' })
    expect(await finishSnapshot(h)).toEqual(expected)
    await finance(h, 20, before.credit_allocations)
  } finally { await h.close() }
}, 30_000)

for (const first of ['finish', 'deletion'] as const) it(`finish与原生注销：${first}先行，实际等待后双方完成且非目标不变`, async () => {
  const h = await setupFinishFixture('postgres')
  try {
    for (const [id, user] of [['owner-one', 'owner'], ['owner-two', 'owner'], ['other-session', 'other']]) {
      await h.database.execute("INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES ($1,$2,'2099','2035')", [id, user])
    }
    const account = createPostgresAccountDeletionStore(h.pool!)
    const expectedIdentity = await account.preflight('owner')
    const before = await finishSnapshot(h)
    const deletion: Action = client => createPostgresAccountDeletionStore({ connect: async () => client }).commit({
      expected: expectedIdentity, emailHash: 'owner-finish-hash', now: finishCommand.now,
    })
    const results = await compete(h, first === 'finish' ? finish : deletion, first === 'finish' ? deletion : finish)
    expect(results[first === 'finish' ? 0 : 1]).toMatchObject({ kind: 'completed' })
    expect(results[first === 'deletion' ? 0 : 1]).toBeUndefined()
    const after = await finishSnapshot(h), complete = finished(before)
    for (const table of ['media_cleanup_operations', 'media_cleanup_targets', 'takedown_requests', 'orders',
      'admin_audit', 'blocked_media', 'email_outbox'] as const) expect(after[table]).toEqual(complete[table])
    expect(after.generations).toEqual(before.generations.filter(g => g.user_id === 'other'))
    expect(after.uploads).toEqual(before.uploads.filter(u => u.user_id === 'other'))
    expect(after.sessions).toEqual(before.sessions.filter(s => s.user_id === 'other'))
    expect(after.users.find(u => u.id === 'other')).toEqual(before.users.find(u => u.id === 'other'))
    expect(after.users.find(u => u.id === 'owner')).toEqual({ ...before.users.find(u => u.id === 'owner'),
      email: 'deleted+owner@deleted.invalid', name: null, avatar_url: null, google_sub: null, status: 'deleted', credits: 0 })
    expect(after.credit_ledger.filter(l => l.reason !== 'account_deleted')).toEqual(before.credit_ledger)
    expect(after.credit_ledger.filter(l => l.reason === 'account_deleted')).toMatchObject([
      { user_id: 'owner', delta: -20, idempotency_key: 'account_deleted:owner' },
    ])
    expect(after.credit_grants).toEqual(before.credit_grants.map(g => ({ ...g, remaining: 0 })))
    await finance(h, 0, [
      ...before.credit_grants.map(g => ({ ledger_key: 'account_deleted:owner', grant_id: g.id, amount: g.remaining })),
      ...before.credit_allocations,
    ])
    expect(await h.database.query('SELECT * FROM deleted_accounts')).toEqual([
      { email_hash: 'owner-finish-hash', deleted_at: finishCommand.now },
    ])
  } finally { await h.close() }
}, 30_000)

for (const first of ['refund', 'finish'] as const) it(`未退款计划：${first}先持锁，锁后新读或回滚恢复保留实际财务与访问字段`, async () => {
  const h = await setupFinishFixture('postgres', 'remove', false)
  try {
    const before = await finishSnapshot(h)
    const results = await compete(h, first === 'refund' ? refund : finish, first === 'refund' ? finish : refund,
      first === 'finish' ? 'ROLLBACK' : 'COMMIT', first === 'finish' ? async () => {
        // finish已拒绝但仍持目标锁，实际退款等待；外部新读证明尚无任何半提交。
        expect(await finishSnapshot(h)).toEqual(before)
      } : undefined)
    expect(results[first === 'refund' ? 0 : 1]).toBe(true)
    if (first === 'finish') {
      expect(results[0]).toBeInstanceOf(Error)
      expect(String(results[0])).toContain('Cleanup finish eligibility')
      const refunded = await finishSnapshot(h)
      expect(refunded.media_cleanup_operations).toEqual(before.media_cleanup_operations)
      expect(refunded.takedown_requests).toEqual(before.takedown_requests)
      expect(refunded.uploads).toEqual(before.uploads)
      expect(refunded.generations.find(g => g.id === 'finished')).toEqual(before.generations.find(g => g.id === 'finished'))
      const retry = await createPostgresMediaCleanupFinishStore(h.pool!).finishReport(finishCommand)
      expect(retry.kind).toBe('completed')
      expect(await finishSnapshot(h)).toEqual(finished(refunded))
    } else expect(results[1]).toMatchObject({ kind: 'completed' })
    const after = await finishSnapshot(h)
    expect(after.generations).toEqual(before.generations.map(g => g.id === 'source'
      ? { ...g, status: 'failed', refunded: 1, error_code: 'content_removed', error_message: 'Removed',
        completed_at: '2035-01-02T00:00:00.000Z', updated_at: finishCommand.now,
        output_r2_key: null, share_poster_key: null }
      : g.id === 'finished' ? { ...g, output_r2_key: null, share_poster_key: null, updated_at: finishCommand.now } : g))
    expect(after.uploads).toEqual(before.uploads)
    expect(after.credit_ledger.filter(l => l.reason !== 'generation_refund')).toEqual(before.credit_ledger)
    expect(after.credit_ledger.filter(l => l.reason === 'generation_refund')).toMatchObject([
      { user_id: 'owner', delta: 10, idempotency_key: 'generation_refund:source' },
    ])
    expect(after.credit_ledger.filter(l => l.reason === 'generation_refund')).toEqual([
      { id: expect.any(String), user_id: 'owner', delta: 10, reason: 'generation_refund', ref_id: 'source',
        idempotency_key: 'generation_refund:source', note: 'content_removed', created_at: '2035-01-02T00:00:00.000Z' },
    ])
    // 除真实退款新增流水、原批次回补及余额外，其余全表必须是约定收尾结果。
    expect(after).toEqual({ ...finished(before), generations: after.generations,
      users: before.users.map(u => u.id === 'owner' ? { ...u, credits: 20 } : u),
      credit_grants: before.credit_grants.map(g => ({ ...g, remaining: Number(g.remaining) + 10 })),
      credit_ledger: after.credit_ledger,
    })
    await finance(h, 20, before.credit_allocations)
  } finally { await h.close() }
}, 30_000)
