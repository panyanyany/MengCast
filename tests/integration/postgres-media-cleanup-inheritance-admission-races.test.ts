import { expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { inheritedTargets, inheritanceCommand, inheritanceSnapshot,
  setupInheritance, type InheritanceHarness } from './media-cleanup-inheritance-fixture'

type Snapshot = Awaited<ReturnType<typeof inheritanceSnapshot>>
type Action = (client: PoolClient) => Promise<unknown>
const now = '2035-02-02T00:00:00.000Z'

/** 扩展原生完整快照，注销还须核对订阅及身份墓碑。 */
async function snapshot(h: InheritanceHarness): Promise<Snapshot> {
  return { ...await inheritanceSnapshot(h),
    subscriptions: await h.database.query('SELECT * FROM subscriptions ORDER BY id'),
    deleted_accounts: await h.database.query('SELECT * FROM deleted_accounts ORDER BY email_hash'),
  }
}

/** 只在实际提交/回滚/ROLLBACK前停门；此前SQL已真实执行，驱动行和错误不替换。 */
function tracked(client: PoolClient, beforeEnd?: () => Promise<void>) {
  let released = 0, ended: 'COMMIT' | 'ROLLBACK' | null = null
  const proxy = new Proxy(client, { get(target, key) {
    if (key === 'release') return () => { released++ }
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === 'COMMIT' || sql === 'ROLLBACK') await beforeEnd?.()
      const result = await target.query(sql, parameters)
      if (sql === 'COMMIT' || sql === 'ROLLBACK') ended = sql
      return result
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { client: proxy, released: () => released, ended: () => ended }
}

/** 只设失败上限，不以延时作为不阻塞证明；成功必须是第二事务实际提交或回滚。 */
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

/** first未提交时启动second；不等待路径须先实际提交/回滚，等待路径须先看到PG依赖。 */
async function compete(h: InheritanceHarness, first: Action, second: Action, wait: boolean,
  afterSecond?: () => Promise<void>) {
  const a = await h.pool!.connect(), b = await h.pool!.connect()
  let release: () => void = () => {}, reached: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const atCommit = new Promise<void>(resolve => { reached = resolve })
  const firstConnection = tracked(a, async () => { reached(); await gate })
  const secondConnection = tracked(b)
  let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
  let afterSecondTask: Promise<void> | undefined
  try {
    const holder = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const waiter = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    firstTask = first(firstConnection.client).catch((error: unknown) => error)
    await bounded(Promise.race([atCommit, firstTask.then(() => { throw new Error('First transaction missed COMMIT/ROLLBACK gate') })]))
    secondTask = second(secondConnection.client).catch((error: unknown) => error)
    if (wait) await blocked(h, waiter, holder, secondTask)
    else {
      await bounded(secondTask)
      expect(secondConnection.ended()).not.toBeNull()
    }
    expect(firstConnection.ended()).toBeNull()
    afterSecondTask = afterSecond?.()
    if (afterSecondTask) await bounded(afterSecondTask)
    release()
    const results = await Promise.all([firstTask, secondTask])
    expect(firstConnection.ended()).toBe(results[0] instanceof Error ? 'ROLLBACK' : 'COMMIT')
    expect(secondConnection.ended()).toBe(results[1] instanceof Error ? 'ROLLBACK' : 'COMMIT')
    expect(firstConnection.released()).toBe(1)
    expect(secondConnection.released()).toBe(1)
    return results
  } finally {
    // 先释放全部门，再等任务归还逻辑连接，最后物理release；观测失败也不能挂住。
    release()
    await Promise.allSettled([firstTask, secondTask, afterSecondTask])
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

/** 全行比较含非目标/费用/退款/分配；余额同时等于原生流水与批次剩余。 */
async function assertSnapshot(h: InheritanceHarness, expected: Snapshot) {
  const actual = await snapshot(h)
  expect(actual).toEqual(expected)
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

/** 每个动作都走实际原生存储；已失效旧上传不能因并发重新准入。 */
function admission(kind: 'reserve' | 'activate' | 'create'): Action {
  return client => {
    const pool = { connect: async () => client }
    if (kind === 'reserve') return createPostgresUploadWriteStore(pool).reserve({
      id: 'new-upload', userId: 'owner', r2Key: 'uploads/new', contentType: 'image/png',
      sizeBytes: 8, sha256: 'hash', createdAt: now,
    })
    if (kind === 'activate') return createPostgresUploadWriteStore(pool).activate({ id: 'upload', userId: 'owner' })
    return createPostgresGenerationCreateStore(pool).create({
      id: 'new-generation', userId: 'owner', templateId: 'style', durationId: 'short', durationSeconds: 5,
      creditsCost: 5, uploadId: 'upload', provider: 'mock', providerMeta: null, now, dailyCap: 10,
    })
  }
}

/** 真实冻结仍保完整原键；旧donor作者责任和所有原逻辑时间不变。 */
const capture: Action = client => createPostgresMediaCleanupCaptureStore({ connect: async () => client }).captureReport(inheritanceCommand)

for (const kind of ['reserve', 'activate', 'create'] as const) {
  for (const first of ['capture', 'admission'] as const) it(`${kind}与继承：${first}先到事务结束门，保全目标且零非法收费`, async () => {
    const h = await setupInheritance('postgres')
    try {
      const before = await snapshot(h)
      const expected = captured(before, 'report:b', inheritedTargets())
      // reserve/activate确实争同hash；create只锁账户/旧upload，不能强造hash等待。
      const results = await compete(h, first === 'capture' ? capture : admission(kind),
        first === 'capture' ? admission(kind) : capture, kind !== 'create',
        kind === 'create' ? async () => assertSnapshot(h, first === 'capture' ? before : expected) : undefined)
      expect(results[first === 'capture' ? 0 : 1]).toMatchObject({ kind: 'prepared', targets: inheritedTargets() })
      const rejected = results[first === 'capture' ? 1 : 0]
      if (kind === 'create') expect(rejected).toMatchObject({ status: 400, code: 'invalid_upload' })
      else expect(rejected).toBe(kind === 'reserve' ? 'content_blocked' : 'invalid_upload')
      await assertSnapshot(h, expected)
    } finally { await h.close() }
  }, 30_000)
}

/** 精确注销期望：保留历史财务，新增一笔真实回收，其他用户与持久清理快照不动。 */
function deleted(before: Snapshot): Snapshot {
  const grants = before.credit_grants.filter(row => row.user_id === 'owner' && Number(row.remaining) > 0)
  const balance = grants.reduce((sum, row) => sum + Number(row.remaining), 0)
  expect(balance).toBe(20)
  const ledger = { id: expect.stringMatching(/^led_/), user_id: 'owner', delta: -balance, reason: 'account_deleted',
    ref_id: null, idempotency_key: 'account_deleted:owner', note: null, created_at: now }
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, credits: 0, email: 'deleted+owner@deleted.invalid',
      name: null, avatar_url: null, google_sub: null, status: 'deleted' } : row),
    generations: before.generations.filter(row => row.user_id !== 'owner'),
    uploads: before.uploads.filter(row => row.user_id !== 'owner'),
    sessions: before.sessions.filter(row => row.user_id !== 'owner'),
    email_outbox: before.email_outbox.filter(row => row.user_id !== 'owner'),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: 0 } : row),
    credit_ledger: [...before.credit_ledger, ledger],
    credit_allocations: [...before.credit_allocations, ...grants.map(row => ({ ledger_key: 'account_deleted:owner', grant_id: row.id, amount: row.remaining }))],
    deleted_accounts: [{ email_hash: 'owner-hash', deleted_at: now }],
  }
}

/** 随机流水ID只匹配格式；排序按业务键，使新流水位置不影响全行原值比较。 */
async function assertDeleted(h: InheritanceHarness, expected: Snapshot) {
  const actual = await snapshot(h)
  for (const rows of [actual, expected]) {
    rows.credit_ledger.sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key)))
    rows.credit_allocations.sort((a, b) => String(a.ledger_key).localeCompare(String(b.ledger_key)) || String(a.grant_id).localeCompare(String(b.grant_id)))
  }
  expect(actual).toEqual(expected)
  for (const user of actual.users) {
    expect(actual.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(actual.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

for (const first of ['capture', 'delete'] as const) it(`注销与继承：${first}先到COMMIT，另一事务先提交且冻结身份及目标不变`, async () => {
  const h = await setupInheritance('postgres')
  try {
    await h.database.execute("UPDATE users SET google_sub='google-owner',name='本人',avatar_url='avatar' WHERE id='owner'")
    await h.database.execute(`INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES
      ('owner-session','owner','2099','2035'),('owner-second','owner','2099','2035'),('other-session','other','2099','2035')`)
    await h.database.execute(`INSERT INTO subscriptions(id,user_id,provider,provider_subscription_id,plan_id,interval,credits_per_month,
      amount_cents,currency,status,cancel_at_period_end,created_at,updated_at)
      VALUES ('canceled','owner','mock','remote','plan','month',10,100,'USD','active',1,'2035','2035')`)
    const identity = await createPostgresAccountDeletionStore(h.pool!).preflight('owner')
    const deletion: Action = client => createPostgresAccountDeletionStore({ connect: async () => client })
      .commit({ expected: identity, emailHash: 'owner-hash', now })
    const before = await snapshot(h)
    const results = await compete(h, first === 'capture' ? capture : deletion,
      first === 'capture' ? deletion : capture, false, async () => {
      if (first === 'capture') await assertDeleted(h, deleted(before))
      else await assertSnapshot(h, captured(before, 'report:b', inheritedTargets()))
    })
    expect(results[first === 'capture' ? 0 : 1]).toMatchObject({ kind: 'prepared', targets: inheritedTargets() })
    expect(results[first === 'delete' ? 0 : 1]).toBeUndefined()
    await assertDeleted(h, deleted(captured(before, 'report:b', inheritedTargets())))
  } finally { await h.close() }
}, 30_000)
