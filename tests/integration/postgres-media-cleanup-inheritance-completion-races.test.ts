import { expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { inheritedTargets, inheritanceCommand, inheritanceSnapshot, reserveInheritance,
  setupInheritance, type InheritanceHarness } from './media-cleanup-inheritance-fixture'
import { finishCommand } from './media-cleanup-finish-fixture'

type Snapshot = Awaited<ReturnType<typeof inheritanceSnapshot>>
type Action = (client: PoolClient) => Promise<unknown>
type PhysicalTarget = Omit<MediaCleanupTargetRow, 'operation_id' | 'notify_owner' | 'captured_live'>

/** 只在实际COMMIT前停门；此前SQL已真实执行，驱动行和错误不替换。 */
function tracked(client: PoolClient, beforeCommit?: () => Promise<void>) {
  let released = 0, committed = false
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'release') return () => { released++ }
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === 'COMMIT') await beforeCommit?.()
      const result = await target.query(sql, parameters)
      if (sql === 'COMMIT') committed = true
      return result
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { client: proxy, released: () => released, committed: () => committed }
}

/** 只设失败上限，不以延时作为不阻塞证明；成功必须是第二事务实际提交。 */
async function bounded<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Expected transaction progress before gate release')), 5000)
    })])
  } finally { clearTimeout(timer) }
}

/** PID依赖正向证明同hash实际等待；提前结束不能当作等待成功。 */
async function blocked(h: InheritanceHarness, waiter: number, holder: number, task: Promise<unknown>) {
  let stop = false
  const observation = (async () => {
    for (let i = 0; i < 100 && !stop; i++) {
      if ((await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])).rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!stop) throw new Error('Expected inheritance hash lock wait')
  })()
  try {
    await Promise.race([observation, task.then(() => { throw new Error('Transaction ended before observed wait') })])
  } finally { stop = true }
}

/** first未提交时启动second；不等待路径须先实际COMMIT，等待路径须先看到PG依赖。 */
async function compete(h: InheritanceHarness, first: Action, second: Action, wait: boolean,
  atGate?: () => Promise<void>, afterSecond?: () => Promise<void>) {
  const a = await h.pool!.connect(), b = await h.pool!.connect()
  let release: () => void = () => {}, reached: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const atCommit = new Promise<void>(resolve => { reached = resolve })
  const firstConnection = tracked(a, async () => { reached(); await gate })
  const secondConnection = tracked(b)
  let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
  let atGateTask: Promise<void> | undefined, afterSecondTask: Promise<void> | undefined
  try {
    const holder = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const waiter = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    firstTask = first(firstConnection.client).catch((error: unknown) => error)
    await bounded(Promise.race([atCommit, firstTask.then(() => { throw new Error('First transaction missed COMMIT gate') })]))
    atGateTask = atGate?.()
    if (atGateTask) await bounded(atGateTask)
    secondTask = second(secondConnection.client).catch((error: unknown) => error)
    if (wait) await blocked(h, waiter, holder, secondTask)
    else {
      expect(await bounded(secondTask)).not.toBeInstanceOf(Error)
      expect(secondConnection.committed()).toBe(true)
    }
    expect(firstConnection.committed()).toBe(false)
    afterSecondTask = afterSecond?.()
    if (afterSecondTask) await bounded(afterSecondTask)
    release()
    const results = await Promise.all([firstTask, secondTask])
    for (const result of results) expect(result).not.toBeInstanceOf(Error)
    expect(firstConnection.released()).toBe(1)
    expect(secondConnection.released()).toBe(1)
    return results
  } finally {
    // 先释放全部门，再等任务归还逻辑连接，最后物理release；观测失败也不能挂住。
    release()
    await Promise.allSettled([firstTask, secondTask, atGateTask, afterSecondTask])
    a.release()
    b.release()
  }
}

/** 冻结只改变本op及新增目标；原阻断记录、旧来源和所有金融字段保留。 */
function captured(before: Snapshot, id: string, targets: MediaCleanupTargetRow[], hash = 'hash', now = inheritanceCommand.now): Snapshot {
  const op = before.media_cleanup_operations.find(row => row.id === id)
  if (!op) throw new Error('Expected capture operation fixture')
  const blocked = before.blocked_media.some(row => row.sha256 === hash) ? before.blocked_media
    : [...before.blocked_media, { sha256: hash, takedown_id: op.report_id, created_at: now }].sort((a, b) => String(a.sha256).localeCompare(String(b.sha256)))
  return { ...before, blocked_media: blocked,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === id
      ? { ...row, status: 'prepared', sha256: hash, prepared_at: now } : row),
    media_cleanup_targets: [...before.media_cleanup_targets, ...targets.map(row => ({ ...row }))].sort((a, b) =>
      String(a.operation_id).localeCompare(String(b.operation_id)) || String(a.kind).localeCompare(String(b.kind)) || String(a.target_id).localeCompare(String(b.target_id))),
  }
}

/** finish只清其目标键并改报告/操作；不把这个数据库能力当作物理删除证明。 */
function finished(before: Snapshot, id = finishCommand.operationId, now = finishCommand.now): Snapshot {
  const op = before.media_cleanup_operations.find(row => row.id === id)
  if (!op) throw new Error('Expected finish operation fixture')
  const targets = new Set(before.media_cleanup_targets.filter(row => row.operation_id === id && row.kind === 'generation').map(row => row.target_id))
  return { ...before,
    media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === id ? { ...row, status: 'completed', completed_at: now } : row),
    takedown_requests: before.takedown_requests.map(row => row.id === op.report_id ? { ...row, status: 'removed', generation_id: op.source_id,
      resolved_by: op.admin_id, resolution_note: op.resolution_note, resolved_at: now } : row),
    generations: before.generations.map(row => targets.has(row.id) ? { ...row, output_r2_key: null, share_poster_key: null, updated_at: now } : row),
  }
}

/** 全行比较含非目标/费用/退款/分配；余额同时等于原生流水与批次剩余。 */
async function assertSnapshot(h: InheritanceHarness, expected: Snapshot) {
  const actual = await inheritanceSnapshot(h)
  expect(actual).toEqual(expected)
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

/** 动作始终调用真实存储；只有专用连接的提交边界由测试控制。 */
const finish: Action = client => createPostgresMediaCleanupFinishStore({ connect: async () => client }).finishReport(finishCommand)
const capture: Action = client => createPostgresMediaCleanupCaptureStore({ connect: async () => client }).captureReport(inheritanceCommand)

for (const first of ['finish', 'capture'] as const) it(`${first}先停COMMIT，另一动作仍实际提交且完整冻结原targets`, async () => {
  const h = await setupInheritance('postgres')
  try {
    const before = await inheritanceSnapshot(h)
    const results = await compete(h, first === 'finish' ? finish : capture, first === 'finish' ? capture : finish, false,
      undefined, async () => assertSnapshot(h, first === 'finish' ? captured(before, 'report:b', inheritedTargets()) : finished(before)))
    expect(results[first === 'finish' ? 0 : 1]).toMatchObject({ kind: 'completed' })
    expect(results[first === 'capture' ? 0 : 1]).toMatchObject({ kind: 'prepared', targets: inheritedTargets() })
    await assertSnapshot(h, finished(captured(before, 'report:b', inheritedTargets())))
  } finally { await h.close() }
}, 30_000)

it('真实来源删除后A finish未COMMIT，B不等待A操作/report锁仍完整继承', async () => {
  const h = await setupInheritance('postgres')
  try {
    await h.database.execute("DELETE FROM generations WHERE user_id='owner'")
    await h.database.execute("DELETE FROM uploads WHERE user_id='owner'")
    const before = await inheritanceSnapshot(h)
    const results = await compete(h, finish, capture, false, undefined,
      async () => assertSnapshot(h, captured(before, 'report:b', inheritedTargets())))
    expect(results[1]).toMatchObject({ kind: 'prepared', targets: inheritedTargets() })
    await assertSnapshot(h, finished(captured(before, 'report:b', inheritedTargets())))
  } finally { await h.close() }
}, 30_000)

for (const missing of [false, true]) it(`A先实际提交完成，B排除整套donor而非半集合，缺源=${missing}`, async () => {
  const h = await setupInheritance('postgres')
  try {
    if (missing) {
      await h.database.execute("DELETE FROM generations WHERE user_id='owner'")
      await h.database.execute("DELETE FROM uploads WHERE user_id='owner'")
    }
    const before = await inheritanceSnapshot(h)
    expect(await createPostgresMediaCleanupFinishStore(h.pool!).finishReport(finishCommand)).toMatchObject({ kind: 'completed' })
    expect(await createPostgresMediaCleanupCaptureStore(h.pool!).captureReport(inheritanceCommand)).toMatchObject({ kind: 'prepared', targets: [] })
    await assertSnapshot(h, captured(finished(before), 'report:b', []))
  } finally { await h.close() }
}, 30_000)

it('不同op同hash实际PID等待；原A先完成后只从新提交B读完整donor', async () => {
  const h = await setupInheritance('postgres')
  try {
    const c = await reserveInheritance(h, 'c')
    const before = await inheritanceSnapshot(h)
    const targets = inheritedTargets(c.id)
    const results = await compete(h, capture, client => createPostgresMediaCleanupCaptureStore({ connect: async () => client })
      .captureReport({ ...inheritanceCommand, operationId: c.id }), true, async () => {
      expect(await createPostgresMediaCleanupFinishStore(h.pool!).finishReport(finishCommand)).toMatchObject({ kind: 'completed' })
      await assertSnapshot(h, finished(before))
    })
    expect(results[1]).toMatchObject({ kind: 'prepared', targets })
    await assertSnapshot(h, captured(finished(captured(before, 'report:b', inheritedTargets())), c.id, targets))
  } finally { await h.close() }
}, 30_000)

it('NULL→known多代等待新donor提交，保持原NULL身份且来源删除后整套继承', async () => {
  const h = await setupInheritance('postgres')
  try {
    await h.database.execute("UPDATE uploads SET sha256=NULL WHERE id='isolated-upload'")
    const a = await reserveInheritance(h, 'unknown', 'isolated')
    const store = createPostgresMediaCleanupCaptureStore(h.pool!)
    const physical: PhysicalTarget[] = [
      { kind: 'generation', target_id: 'isolated', user_id: 'other', r2_key: 'outputs/isolated', poster_key: 'outputs/isolated-poster', refund_required: 0 },
      { kind: 'upload', target_id: 'isolated-upload', user_id: 'other', r2_key: 'uploads/isolated', poster_key: null, refund_required: 0 },
    ]
    expect((await store.captureReport({ operationId: a.id, sha256: null, now: '2035-03-01' })).targets).toEqual(
      physical.map(row => ({ ...row, operation_id: a.id, notify_owner: row.kind === 'generation' ? 1 : 0, captured_live: 1 })))
    const b = await reserveInheritance(h, 'known', 'isolated'), c = await reserveInheritance(h, 'third', 'isolated')
    const before = await inheritanceSnapshot(h)
    const bTargets: MediaCleanupTargetRow[] = physical.map(row => ({ ...row, operation_id: b.id, notify_owner: 0, captured_live: 0 }))
    const cTargets = bTargets.map(row => ({ ...row, operation_id: c.id }))
    const action = (id: string): Action => client => createPostgresMediaCleanupCaptureStore({ connect: async () => client })
      .captureReport({ operationId: id, sha256: 'calculated', now: '2035-04-01' })
    const withoutSources = finished(before, a.id, '2035-04-02')
    withoutSources.generations = withoutSources.generations.filter(row => row.id !== 'isolated')
    withoutSources.uploads = withoutSources.uploads.filter(row => row.id !== 'isolated-upload')
    const results = await compete(h, action(b.id), action(c.id), true, async () => {
      expect(await createPostgresMediaCleanupFinishStore(h.pool!).finishReport({ operationId: a.id, now: '2035-04-02' })).toMatchObject({ kind: 'completed' })
      await h.database.execute("DELETE FROM generations WHERE id='isolated'")
      await h.database.execute("DELETE FROM uploads WHERE id='isolated-upload'")
      await assertSnapshot(h, withoutSources)
    })
    expect(results[0]).toMatchObject({ kind: 'prepared', targets: bTargets })
    expect(results[1]).toMatchObject({ kind: 'prepared', targets: cTargets })
    await assertSnapshot(h, captured(captured(withoutSources, b.id, bTargets, 'calculated', '2035-04-01'), c.id, cTargets, 'calculated', '2035-04-01'))
  } finally { await h.close() }
}, 30_000)
