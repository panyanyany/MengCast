import { describe, expect, it } from 'vitest'
import { createD1GenerationPollStore } from '../../src/server/platform/database/d1-generation-poll-store'
import { createPostgresGenerationPollStore } from '../../src/server/platform/database/postgres-generation-poll-store'
import type { GenerationPollIdentity } from '../../src/server/generations/poll-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'
import { boundedRetention, settleRetention, waitRetentionBlocker } from './media-retention-race-support'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
const now = '2035-06-04T00:00:00.000Z'
const identity: GenerationPollIdentity = { generationId: 'generation', userId: 'owner', provider: 'fal', requestId: 'remote', attempts: 1 }
const command = { ...identity, now }
/** 完整十八表；独立命令只允许目标任务updated_at改变。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
}
function touched(before: Awaited<ReturnType<typeof snapshot>>) {
  return { ...before, generations: before.generations.map(row => row.id === identity.generationId ? { ...row, updated_at: now } : row) }
}
const factory = (h: Pick<Harness, 'd1' | 'pool'>) => h.d1
  ? createD1GenerationPollStore(h.d1) : createPostgresGenerationPollStore(h.pool!)
/** processing是明确历史起点，账务与两账户由真实准入fixture建立。 */
async function using(backend: 'd1' | 'postgres', run: (h: Harness) => Promise<void>) {
  const h = await setupInitialSubmission(backend, false)
  try {
    await h.database.execute("UPDATE generations SET status='processing',attempts=1,provider_request_id='remote',provider_meta=' {broken 😀' WHERE id='generation'")
    await run(h)
  } finally { await h.close() }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生poll读取与心跳`, () => {
  it('缺行null且原行逐字段返回，不隐藏终态清理标记或损坏meta', async () => {
    await using(backend, async h => {
      const store = factory(h)
      expect(await store.read('missing')).toBeNull()
      for (const patch of ["status='queued'", "status='processing'", "status='succeeded'", "status='failed'",
        "status='processing',removed_at='removed'", "removed_at=NULL,expired_at='expired'", "provider_meta=NULL", "provider_meta=''"]) {
        await h.database.execute(`UPDATE generations SET ${patch} WHERE id='generation'`)
        const before = await snapshot(h)
        expect(Object.keys(before)).toHaveLength(18)
        expect(await store.read('generation')).toEqual(before.generations.find(row => row.id === 'generation'))
        expect(await snapshot(h)).toEqual(before)
      }
    })
  })
  it('合法pending只改updated_at，两账户三账和attempts保持', async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).touchPending(command)).toBe(true)
      expect(await snapshot(h)).toEqual(touched(before))
      for (const userId of ['owner', 'other']) expect(await h.read({ userId, orderId: 'missing',
        generationId: userId === 'owner' ? 'generation' : 'other-generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    })
  })
  const mismatches: Array<Partial<GenerationPollIdentity>> = [{ generationId: 'missing' }, { userId: 'other' },
    { provider: 'mock' }, { requestId: 'different' }, { requestId: '' }, { attempts: 0 }, { attempts: 2 }]
  for (const patch of mismatches) it(`错误快照身份不写:${JSON.stringify(patch)}`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).touchPending({ ...command, ...patch })).toBe(false)
      expect(await snapshot(h)).toEqual(before)
    })
  })
  const staleStates = ["status='queued'", "status='succeeded'", "status='failed'", "removed_at='removed'",
    "expired_at='expired'", 'provider_request_id=NULL', "provider_request_id=''", "provider_request_id='new-remote'",
    'attempts=2', "provider='mock'", "user_id='other'", "DELETE"]
  for (const state of staleStates) it(`读取后持久状态变化拒绝旧pending:${state}`, async () => {
    await using(backend, async h => {
      const store = factory(h), row = await store.read('generation')
      expect(row).toMatchObject({ provider_request_id: 'remote', attempts: 1, status: 'processing' })
      const stale = { generationId: row!.id, userId: row!.user_id, provider: row!.provider,
        requestId: row!.provider_request_id!, attempts: row!.attempts, now }
      await h.database.execute(state === 'DELETE' ? "DELETE FROM generations WHERE id='generation'"
        : `UPDATE generations SET ${state} WHERE id='generation'`)
      const before = await snapshot(h)
      expect(await store.touchPending(stale)).toBe(false)
      expect(await snapshot(h)).toEqual(before)
    })
  })
  it('不添加active/upload/refunded/meta或单调时间门，attempts采用快照等值', async () => {
    await using(backend, async h => {
      await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      await h.database.execute("UPDATE uploads SET write_state='pending',expired_at='expired' WHERE id='upload:owner'")
      await h.database.execute("UPDATE generations SET attempts=3,refunded=1,updated_at='2099' WHERE id='generation'")
      const before = await snapshot(h)
      expect(await factory(h).touchPending({ ...command, attempts: 3 })).toBe(true)
      expect(await snapshot(h)).toEqual(touched(before))
    })
  })
  for (const fault of ['read', 'touch'] as const) it(`原生${fault}故障保原Error与stack且全表不变`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      if (fault === 'read') await h.database.execute('ALTER TABLE generations RENAME TO broken_poll_generations')
      else if (h.d1) await h.database.execute(`CREATE TRIGGER reject_poll BEFORE UPDATE OF updated_at ON generations
        BEGIN SELECT RAISE(ABORT,'poll_touch_check'); END`)
      else {
        await h.database.execute(`CREATE FUNCTION reject_poll() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'poll_touch_check' USING ERRCODE='23514'; END $$`)
        await h.database.execute('CREATE TRIGGER reject_poll BEFORE UPDATE OF updated_at ON generations FOR EACH ROW EXECUTE FUNCTION reject_poll()')
      }
      const observed = observeRecoveryDriver(h), store = factory(observed.native)
      let failure: unknown
      try { if (fault === 'read') await store.read('generation'); else await store.touchPending(command) }
      catch (error) { failure = error }
      finally { if (fault === 'read') await h.database.execute('ALTER TABLE broken_poll_generations RENAME TO generations') }
      expect(observed.errors).toHaveLength(1)
      expect(failure).toBeInstanceOf(Error)
      expect(failure).toBe(observed.errors[0]!.error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0]!.stack)
      expect(observed.errors[0]!.stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    })
  })
})

/** 真行锁证明两种提交顺序；timeout只是失败边界，绝不推断成功。 */
for (const first of ['terminal', 'touch'] as const) it(`PG ${first}先提交后另一事务重核或保留终态`, async () => {
  await using('postgres', async h => {
    const holder = await h.pool!.connect(), waiter = await h.pool!.connect()
    let task: ReturnType<typeof settleRetention> | undefined
    try {
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const waiterPid = (await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      expect(holderPid).not.toBe(waiterPid)
      const before = await snapshot(h)
      await holder.query('BEGIN')
      if (first === 'terminal') await holder.query("UPDATE generations SET status='failed',updated_at='terminal' WHERE id='generation'")
      else expect(await createPostgresGenerationPollStore(holder).touchPending(command)).toBe(true)
      await waiter.query('BEGIN')
      task = settleRetention<unknown>(first === 'terminal'
        ? createPostgresGenerationPollStore(waiter).touchPending(command)
        : waiter.query("UPDATE generations SET status='failed',updated_at='terminal' WHERE id='generation'"))
      const blockers = await waitRetentionBlocker(h.pool!, holderPid, waiterPid, task)
      expect(blockers).toContain(holderPid)
      const activity = (await h.pool!.query<{ query: string; wait_event_type: string }>(
        'SELECT query,wait_event_type FROM pg_stat_activity WHERE pid=$1', [waiterPid])).rows[0]!
      expect(activity.wait_event_type).toBe('Lock')
      expect(activity.query).toContain('UPDATE generations')
      expect(await snapshot(h)).toEqual(before)
      await holder.query('COMMIT')
      const result = await boundedRetention(task)
      expect(result.status).toBe('fulfilled')
      if (first === 'terminal') expect(result).toEqual({ status: 'fulfilled', value: false })
      else expect(result).toMatchObject({ status: 'fulfilled', value: { rowCount: 1 } })
      await waiter.query('COMMIT')
      expect(await snapshot(h)).toEqual({ ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, status: 'failed', updated_at: 'terminal' } : row) })
      process.stdout.write(`poll CAS lock evidence ${JSON.stringify({ first, holderPid, waiterPid, blockers,
        query: activity.query, commits: ['holder', 'waiter'] })}\n`)
    } finally {
      try {
        await holder.query('ROLLBACK')
        await waiter.query('ROLLBACK')
        await task
      } finally { holder.release(); waiter.release() }
    }
  })
})
