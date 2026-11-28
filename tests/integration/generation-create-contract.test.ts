import { createGeneration as createWorkersGeneration } from '../../src/server/platform/workers-generation'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGeneration, type GenerationCreateDependencies, type GenerationCreateInput } from '../../src/server/generation-create'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { ledgerStatements } from '../../src/server/credits'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const input: GenerationCreateInput = {
  userId: 'u', templateId: 't', durationId: 'd', durationSeconds: 5, creditsCost: 7,
  uploadId: 'upload', provider: 'mock', providerMeta: null, dailyCap: 10,
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** 真实原生创建和退款能力共享数据库；队列与通知通过具体端口观测提交结果。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const marker = backend === 'd1' ? '?' : '$1'
  await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES ('u','u@example.com',${marker})`, ['2026-10-27'])
  await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at)
    VALUES ('upload','u','uploads/u/image','image/png',1,${marker})`, ['2026-10-27'])
  const entry = { userId: 'u', delta: 4, expiresAt: '2090-01-01', reason: 'purchase' as const, idempotencyKey: 'initial', note: 'enqueue_failed' }
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry))
  else await postPostgresLedger(h.pool!, entry)
  const permanent = { userId: 'u', delta: 6, reason: 'purchase' as const, idempotencyKey: 'permanent' }
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, permanent))
  else await postPostgresLedger(h.pool!, permanent)
  const deps: GenerationCreateDependencies = {
    store: h.d1 ? createD1GenerationCreateStore(h.d1) : createPostgresGenerationCreateStore(h.pool!),
    enqueueSubmit: vi.fn(async () => {}),
    failure: {
      store: h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!),
      notifyFinished: vi.fn(async () => {}),
    },
  }
  return { ...h, deps }
}

describe.each(['d1', 'postgres'] as const)('%s 创建共用入口', (backend) => {
  it('原生创建成功后才入队', async () => {
    const h = await setup(backend)
    try {
      vi.useFakeTimers({ toFake: ['Date'] })
      const fixed = '2035-01-01T00:00:00.000Z'
      vi.setSystemTime(fixed)
      h.deps.enqueueSubmit = vi.fn(async (id) => {
        expect(await h.database.first('SELECT id,status FROM generations WHERE id=' + (h.d1 ? '?' : '$1'), [id]))
          .toEqual({ id, status: 'queued' })
        expect(await h.database.first("SELECT credits FROM users WHERE id='u'")).toEqual({ credits: 3 })
        expect(await h.database.first('SELECT delta,idempotency_key,created_at FROM credit_ledger WHERE ref_id=' + (h.d1 ? '?' : '$1'), [id]))
          .toEqual({ delta: -7, idempotency_key: `generation:${id}`, created_at: fixed })
        vi.setSystemTime('2035-01-02T00:00:00.000Z')
      })
      const row = await createGeneration(h.deps, input)
      expect(row.status).toBe('queued')
      expect(row.created_at).toBe(fixed)
      expect(row.updated_at).toBe(fixed)
      expect(row.id).toMatch(/^gen_/)
      expect(h.deps.failure.notifyFinished).not.toHaveBeenCalled()
      expect(h.deps.enqueueSubmit).toHaveBeenCalledWith(row.id)
    } finally { await h.close() }
  })

  it('入队失败原路补偿提交后才通知并返回 503', async () => {
    const h = await setup(backend)
    const queueError = new Error('queue unavailable')
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let id = ''
      h.deps.enqueueSubmit = async (created) => {
        id = created
        throw queueError
      }
      h.deps.failure.notifyFinished = vi.fn(async (generationId) => {
        expect(generationId).toBe(id)
        expect(await h.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'failed', refunded: 1 })
        expect(await h.database.first("SELECT credits FROM users WHERE id='u'")).toEqual({ credits: 10 })
      })
      await expect(createGeneration(h.deps, input)).rejects.toMatchObject({ status: 503, code: 'queue_unavailable' })
      expect(logger).toHaveBeenCalledWith('enqueue failed', queueError)
      expect(h.deps.failure.notifyFinished).toHaveBeenCalledOnce()
      expect(await h.database.query('SELECT amount,remaining,expires_at FROM credit_grants ORDER BY amount'))
        .toEqual([{ amount: 4, remaining: 4, expires_at: '2090-01-01' }, { amount: 6, remaining: 6, expires_at: null }])
      expect(await h.database.first("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual({ delta: 7, idempotency_key: `generation_refund:${id}` })
    } finally { await h.close() }
  })

  it('创建资格拒绝不入队、不退款', async () => {
    const h = await setup(backend)
    const refund = vi.spyOn(h.deps.failure.store, 'fail')
    try {
      const before = await snapshot(h)
      await expect(createGeneration(h.deps, { ...input, creditsCost: 11 })).rejects.toMatchObject({ code: 'insufficient_credits' })
      expect(h.deps.enqueueSubmit).not.toHaveBeenCalled()
      expect(refund).not.toHaveBeenCalled()
      expect(await snapshot(h)).toEqual(before)
    } finally { await h.close() }
  })

  it.each(['check', 'unique'] as const)('退款未知%s保留原驱动异常和创建借记，待后续补偿', async (kind) => {
    const h = await setup(backend)
    const original = captureRefundError(h)
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    const queueError = new Error('queue unavailable')
    let committed: unknown
    try {
      h.deps.enqueueSubmit = async () => {
        committed = await snapshot(h)
        if (kind === 'check') {
          if (h.d1) {
            await h.database.execute('CREATE TABLE refund_tail_guard(ok INTEGER CONSTRAINT unknown_refund_tail CHECK(ok=1))')
            await h.database.execute(`CREATE TRIGGER reject_refund_tail BEFORE UPDATE OF credits ON users
              WHEN NEW.credits>OLD.credits BEGIN INSERT INTO refund_tail_guard VALUES(0); END`)
          } else await h.database.execute('ALTER TABLE users ADD CONSTRAINT unknown_refund_tail CHECK(credits<=3)')
        } else await h.database.execute('CREATE UNIQUE INDEX unknown_refund_note ON credit_ledger(note)')
        throw queueError
      }
      const error = await createGeneration(h.deps, input).catch((failure: unknown) => failure)
      expect(error).toBe(original.error())
      expect(error).toMatchObject({ stack: original.stack() })
      if (h.d1) expect(error).toMatchObject({ message: expect.stringContaining(kind === 'check' ? 'unknown_refund_tail' : 'credit_ledger.note') })
      else expect(error).toMatchObject({ code: kind === 'check' ? '23514' : '23505', constraint: kind === 'check' ? 'unknown_refund_tail' : 'unknown_refund_note' })
      expect(logger).toHaveBeenCalledWith('enqueue failed', queueError)
      expect(await snapshot(h)).toEqual(committed)
      expect(await h.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'queued', refunded: 0 })
      expect(h.deps.failure.notifyFinished).not.toHaveBeenCalled()
    } finally { await h.close() }
  })
})

type Harness = Awaited<ReturnType<typeof setup>>

/** 不包含 schema 元数据，完整比较创建已提交后的任务与三账。 */
async function snapshot(h: Harness) {
  const rows = []
  for (const table of ['users', 'generations', 'credit_ledger', 'credit_grants', 'credit_allocations']) {
    rows.push(await h.database.query(`SELECT * FROM ${table} ORDER BY 1`))
  }
  return rows
}

/** 只观测真实驱动异常，不伪造数据库失败或替换领域实现。 */
function captureRefundError(h: Harness) {
  let original: unknown
  let stack: string | undefined
  const capture = (error: unknown) => {
    original = error
    stack = error instanceof Error ? error.stack : undefined
  }
  if (h.d1) {
    const batch = h.d1.batch.bind(h.d1)
    vi.spyOn(h.d1, 'batch').mockImplementation(async <T = unknown>(statements: D1PreparedStatement[]) => {
      try { return await batch<T>(statements) } catch (error) { capture(error); throw error }
    })
  } else {
    const pool = new Proxy(h.pool!, { get(target, key) {
      if (key === 'connect') return async () => new Proxy(await target.connect(), { get(client, property) {
        const value = Reflect.get(client, property)
        if (property === 'query') return async (...args: unknown[]) => {
          try { return await Reflect.apply(value, client, args) } catch (error) { capture(error); throw error }
        }
        return typeof value === 'function' ? value.bind(client) : value
      } })
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    h.deps.failure.store = createPostgresGenerationFailureStore(pool)
  }
  return { error: () => original, stack: () => stack }
}

it.each([false, true])('旧 Env D1 桥接实际队列消息，入队失败=%s', async (rejects) => {
  const h = await setup('d1')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let sent: unknown
  const env = { DB: h.d1, VIDEO_QUEUE: { async send(message: unknown) {
    sent = message
    expect(await h.database.first('SELECT status,refunded FROM generations')).toEqual({ status: 'queued', refunded: 0 })
    if (rejects) throw new Error('queue unavailable')
  } } } as unknown as Env
  try {
    const pending = createWorkersGeneration(env, input)
    if (rejects) await expect(pending).rejects.toMatchObject({ status: 503, code: 'queue_unavailable' })
    else expect((await pending).status).toBe('queued')
    const row = await h.database.first<{ id: string; status: string; refunded: number }>('SELECT id,status,refunded FROM generations')
    expect(sent).toEqual({ kind: 'submit', generationId: row!.id })
    expect(row!.status).toBe(rejects ? 'failed' : 'queued')
    expect(row!.refunded).toBe(rejects ? 1 : 0)
  } finally { await h.close() }
})
