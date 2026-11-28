import { expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createPostgresUploadWriteStore } from '../../src/server/platform/database/postgres-upload-write-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness } from './business-harness'

const now = '2035-01-01T00:00:00.000Z'
const capture = { operationId: 'op', sha256: 'hash', now }
const upload = {
  id: 'upload', userId: 'owner', r2Key: 'uploads/owner/input', contentType: 'image/png',
  sizeBytes: 8, sha256: 'hash', createdAt: now,
}
const generation = {
  id: 'generation', userId: 'owner', templateId: 'style', durationId: 'short', durationSeconds: 5,
  creditsCost: 5, uploadId: 'upload', provider: 'mock', providerMeta: null, now, dailyCap: 10,
}

/** 真实预约及流水入账；冻结来源上传，初始无生成也没有手工修改余额或批次。 */
async function setup() {
  const h = await createBusinessHarness('postgres')
  await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
  await postPostgresLedger(h.pool!, {
    userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'fixture:race',
  })
  expect(await createPostgresUploadWriteStore(h.pool!).reserve(upload)).toBe('reserved')
  await h.database.execute(`INSERT INTO media_cleanup_operations(
    id,kind,status,created_at,report_id,action,source_upload_id,source_user_id,source_r2_key,source_sha256,sha256)
    VALUES ('op','takedown','reserved',$1,'report','remove','upload','owner',$2,'hash','hash')`, [now, upload.r2Key])
  return h
}
type Harness = Awaited<ReturnType<typeof setup>>

/** 固定真实连接，仅在实际COMMIT前设置屏障；所有驱动SQL和返回行保持原样。 */
function pinned(client: PoolClient, beforeCommit?: () => Promise<void>) {
  return new Proxy(client, { get(target, key) {
    if (key === 'release') return () => {}
    if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
      if (sql === 'COMMIT') await beforeCommit?.()
      return target.query(sql, parameters)
    }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  } })
}

/** 实际PID锁依赖是顺序证据；任务提前结束不能用固定延时伪装成等待。 */
async function waitBlocked(h: Harness, waiter: number, holder: number, task: Promise<unknown>) {
  let stop = false
  const observed = (async () => {
    for (let i = 0; i < 100 && !stop; i++) {
      const result = await h.pool!.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [holder, waiter])
      if (result.rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!stop) throw new Error('Expected real capture PostgreSQL lock wait')
  })()
  try {
    await Promise.race([observed, task.then(() => { throw new Error('Transaction completed before lock wait') })])
  } finally { stop = true }
}

/** 全行账务快照与三账求和同时验证，拒绝不能留下部分借记或扣费分配。 */
async function finance(h: Harness, charged: boolean) {
  const user = await h.database.first<{ credits: number }>("SELECT credits FROM users WHERE id='owner'")
  const ledger = await h.database.query<{ delta: number }>('SELECT delta FROM credit_ledger')
  const grants = await h.database.query<{ remaining: number }>('SELECT remaining FROM credit_grants')
  const balance = charged ? 15 : 20
  expect(user?.credits).toBe(balance)
  expect(ledger.reduce((sum, row) => sum + row.delta, 0)).toBe(balance)
  expect(grants.reduce((sum, row) => sum + row.remaining, 0)).toBe(balance)
  expect(await h.database.query('SELECT ledger_key,amount FROM credit_allocations')).toEqual(
    charged ? [{ ledger_key: 'generation:generation', amount: 5 }] : [])
  const snapshot = []
  for (const table of ['users', 'credit_ledger', 'credit_grants', 'credit_allocations']) {
    snapshot.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1`))
  }
  return snapshot
}

type Action = 'capture' | 'reserve' | 'activate' | 'create'
/** 每个动作调用真实原生入口，连接代理不提供模拟行、错误或替代事务。 */
function run(action: Action, client: PoolClient, retry = false): Promise<unknown> {
  const pool = { connect: async () => client }
  if (action === 'capture') {
    return createPostgresMediaCleanupCaptureStore(pool).captureReport(
      retry ? { ...capture, sha256: 'different', now: 'later' } : capture)
  }
  if (action === 'reserve') return createPostgresUploadWriteStore(pool).reserve({ ...upload, id: 'new-upload' })
  if (action === 'activate') return createPostgresUploadWriteStore(pool).activate(upload)
  return createPostgresGenerationCreateStore(pool).create(generation)
}

for (const other of ['capture', 'reserve', 'activate', 'create'] as const) {
  const orders = other === 'capture' ? ['capture'] as const : ['capture', 'other'] as const
  for (const first of orders) it(`${other}与capture：${first}先持锁，真实等待后按提交序列冻结范围和三账`, async () => {
    const h = await setup()
    const holder = await h.pool!.connect(), waiter = await h.pool!.connect()
    let release: () => void = () => {}, reached: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const atCommit = new Promise<void>(resolve => { reached = resolve })
    let firstTask: Promise<unknown> | undefined, secondTask: Promise<unknown> | undefined
    try {
      if (other === 'create') expect(await createPostgresUploadWriteStore(h.pool!).activate(upload)).toBe('ready')
      const beforeFinance = await finance(h, false)
      const a = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const b = (await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const firstAction = first === 'capture' ? 'capture' : other
      const secondAction = first === 'capture' ? other : 'capture'
      const firstClient = pinned(holder, async () => { reached(); await gate })
      firstTask = run(firstAction, firstClient).catch((error: unknown) => error)
      await Promise.race([atCommit, firstTask.then(() => { throw new Error('First transaction missed commit boundary') })])
      secondTask = run(secondAction, pinned(waiter), other === 'capture').catch((error: unknown) => error)
      await waitBlocked(h, b, a, secondTask)
      release()
      const firstResult = await firstTask, secondResult = await secondTask
      const plan = first === 'capture' ? firstResult : secondResult
      expect(plan).toMatchObject({ kind: 'prepared', operation: { id: 'op', status: 'prepared', sha256: 'hash', prepared_at: now } })
      if (other === 'capture') {
        expect(secondResult).toEqual({ ...(firstResult as object), kind: 'existing' })
        expect(await finance(h, false)).toEqual(beforeFinance)
      } else {
        const outcome = first === 'capture' ? secondResult : firstResult
        if (first === 'capture') {
          if (other === 'create') expect(outcome).toMatchObject({ status: 400, code: 'invalid_upload' })
          else expect(outcome).toBe(other === 'reserve' ? 'content_blocked' : 'invalid_upload')
          expect(await finance(h, false)).toEqual(beforeFinance)
        } else {
          if (other === 'create') expect(outcome).toMatchObject({ id: 'generation', status: 'queued' })
          else expect(outcome).toBe(other === 'reserve' ? 'reserved' : 'ready')
          if (other === 'create') await finance(h, true)
          else expect(await finance(h, false)).toEqual(beforeFinance)
        }
      }
      const targets = await h.database.query('SELECT kind,target_id,refund_required FROM media_cleanup_targets ORDER BY kind,target_id')
      const created = other === 'create' && first === 'other'
      const reserved = other === 'reserve' && first === 'other'
      expect(targets).toEqual([
        ...(created ? [{ kind: 'generation', target_id: 'generation', refund_required: 1 }] : []),
        ...(reserved ? [{ kind: 'upload', target_id: 'new-upload', refund_required: 0 }] : []),
        { kind: 'upload', target_id: 'upload', refund_required: 0 },
      ])
      expect(await h.database.query('SELECT id,write_state,expired_at FROM uploads ORDER BY id')).toEqual([
        ...(reserved ? [{ id: 'new-upload', write_state: 'pending', expired_at: now }] : []),
        { id: 'upload', write_state: other === 'create' || (other === 'activate' && first === 'other') ? 'ready' : 'pending', expired_at: now },
      ])
      expect(await h.database.query('SELECT id,status,removed_at,refunded FROM generations')).toEqual(
        created ? [{ id: 'generation', status: 'queued', removed_at: now, refunded: 0 }] : [])
      expect(await h.database.query('SELECT * FROM blocked_media')).toEqual([{ sha256: 'hash', takedown_id: 'report', created_at: now }])
    } finally {
      // 失败也先放行COMMIT再等待全部工作，避免持锁等待互相阻塞；最后归还专用连接。
      release()
      await Promise.allSettled([firstTask, secondTask])
      holder.release()
      waiter.release()
      await h.close()
    }
  }, 30_000)
}
