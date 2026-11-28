import { describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { type SceneFileTransferCommand, type SceneFileClaimCommand, type SceneFilePrepareCommand } from '../../src/server/generations/scene-file-store'
import { createD1SceneFileStore } from '../../src/server/platform/database/d1-scene-file-store'
import { createPostgresSceneFileStore } from '../../src/server/platform/database/postgres-scene-file-store'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createD1GenerationStartStore } from '../../src/server/platform/database/d1-generation-start-store'
import { createPostgresGenerationStartStore } from '../../src/server/platform/database/postgres-generation-start-store'
import { createD1SubmissionReceiptStore } from '../../src/server/platform/database/d1-submission-receipt-store'
import { createPostgresSubmissionReceiptStore } from '../../src/server/platform/database/postgres-submission-receipt-store'
import { createD1SubmissionApplicationStore } from '../../src/server/platform/database/d1-submission-application-store'
import { createPostgresSubmissionApplicationStore } from '../../src/server/platform/database/postgres-submission-application-store'
import { initialPlan, setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
type Native = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
const factory = (h: Native) => h.d1 ? createD1SceneFileStore(h.d1) : createPostgresSceneFileStore(h.pool!)
const now = '2035-06-01T00:00:01.000Z'
const continuation = JSON.stringify({ stage: 'scene', generationId: 'generation', durationSeconds: 5,
  sourceVideoUrl: 'https://frozen.example/source', webhookUrl: 'https://frozen.example/callback', prompt: null,
  video: { model: 'frozen-model', resolution: 'frozen-resolution', prompt: 'frozen-prompt', routingOnly: ['frozen-route'] } })
const command: SceneFilePrepareCommand = { generation_id: 'generation', file_plan_id: 'file-plan', user_id: 'owner',
  scene_plan_id: 'plan', scene_request_id: 'scene-remote', auth_identity: 'fixture-version', files_key: 'generation:scene-file',
  file_name: 'scene.png', media_type: 'image/png', byte_length: 7, sha256: 'a'.repeat(64),
  raw_body: '{ "files": [{"name":"scene.png", "media_type":"image/png", "size":7}] }\n', expected_continuation_body: continuation, now }
/** 完整十九表，不把查询actual回填成期望。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  return { ...await recoveryStoreSnapshot(h), generation_submissions: await h.database.query('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
    generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id') }
}
/** 真实准入及scene prepare/start/receipt/apply，不裸INSERT Files或只改processing。 */
async function using(backend: 'd1' | 'postgres', run: (h: Harness) => Promise<void>) {
  const h = await setupInitialSubmission(backend, true)
  try {
    const initial = { ...initialPlan(true), continuation_body: continuation }
    const plan = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    expect((await plan.prepare(initial)).kind).toBe('prepared')
    const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
    expect((await start.startPrepared({ generation_id: 'generation', stage: 'scene', plan_id: 'plan', claim_token: 'initial-token', now })).kind).toBe('started')
    const initialReceipt = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
    expect((await initialReceipt.recordReceipt({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token',
      requestId: 'scene-remote', resultMeta: '{"stage":"scene"}', now })).kind).toBe('recorded')
    const apply = h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
    expect((await apply.applyAccepted({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token', now })).kind).toBe('applied')
    expect((await factory(h).prepare(command)).kind).toBe('prepared')
    expect((await factory(h).claim(claim)).kind).toBe('claimed')
    expect((await factory(h).recordReceipt(receipt)).kind).toBe('recorded')
    await run(h)
  } finally { await h.close() }
}
const claim: SceneFileClaimCommand = { generation_id: 'generation', file_plan_id: 'file-plan',
  auth_identity: 'fixture-version', claim_token: 'register-once', now: '2035-06-01T00:00:02.000Z' }
const receipt = { ...claim, file_id: 'remote-file', now: '2035-06-01T00:00:03.000Z' }
const transfer: SceneFileTransferCommand = { ...receipt, now: '2035-06-01T00:00:04.000Z' }
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Files当前持久外发资格`, () => {
  it('registered完整当前父链授本次资格但不续租/不改十九表；再次HTTP前须重核', async () => {
    await using(backend, async h => {
      const before = await snapshot(h), expected = { kind: 'authorized', row: before.generation_scene_files[0]! }
      expect(await factory(h).authorizeTransfer(transfer)).toEqual(expected)
      expect(await factory(h).authorizeTransfer(transfer)).toEqual(expected)
      expect(await snapshot(h)).toEqual(before)
      await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      const changed = await snapshot(h)
      // 先前read和授权均不能在本次父链变化后作为另一HTTP许可。
      expect((await factory(h).read('generation'))?.phase).toBe('registered')
      expect(await factory(h).authorizeTransfer(transfer)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(changed)
    })
  })
  const mismatch: Array<Partial<SceneFileTransferCommand>> = [{ generation_id: 'missing' }, { file_plan_id: 'other' },
    { auth_identity: 'rotated' }, { claim_token: 'other' }, { file_id: 'other' }]
  for (const patch of mismatch) it(`错误本代责任拒绝:${JSON.stringify(patch)}`, async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      expect(await factory(h).authorizeTransfer({ ...transfer, ...patch })).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual(before)
    })
  })
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE user_id='owner'",
    "UPDATE uploads SET expired_at='expired' WHERE user_id='owner'", "UPDATE generations SET provider_request_id='other' WHERE id='generation'",
    "UPDATE generations SET provider_meta='{}' WHERE id='generation'", "UPDATE generations SET started_at='other' WHERE id='generation'",
    "UPDATE generations SET status='failed' WHERE id='generation'", "UPDATE generations SET refunded=1 WHERE id='generation'",
    "UPDATE generations SET removed_at='removed' WHERE id='generation'", "UPDATE generations SET expired_at='expired' WHERE id='generation'",
    "UPDATE generation_submissions SET retired_at='retired',endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL WHERE generation_id='generation'",
    "UPDATE generation_submissions SET phase='unknown',request_id=NULL,result_meta=NULL,accepted_at=NULL WHERE generation_id='generation'",
    "UPDATE generation_scene_files SET phase='prepared',claim_token=NULL,file_id=NULL",
    "UPDATE generation_scene_files SET phase='registering',file_id=NULL",
    "UPDATE generation_scene_files SET phase='unknown',file_id=NULL",
    "UPDATE generation_scene_files SET phase='invalid'",
    "UPDATE generation_scene_files SET phase='ready',remote_expires_at='2035-06-01T00:10:00.000Z',ready_checked_at='2035-06-01T00:00:03.000Z'",
    "UPDATE generation_scene_files SET remote_expires_at='2035-06-01T00:00:04.000Z'",
    "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
    it(`失去资格零写:${sql}`, async () => {
      await using(backend, async h => {
        await h.database.execute(sql); const before = await snapshot(h)
        expect(await factory(h).authorizeTransfer(transfer)).toEqual({ kind: 'ineligible' }); expect(await snapshot(h)).toEqual(before)
      })
    })
  it('不合法时间明确诊断；真实缺表SQL错误保原driver对象/stack，恢复后十九表完全相同', async () => {
    await using(backend, async h => {
      const before = await snapshot(h)
      await expect(factory(h).authorizeTransfer({ ...transfer, now: 'bad' })).rejects.toThrow('Invalid scene file transfer time')
      await h.database.execute('ALTER TABLE uploads RENAME TO transfer_hidden_uploads')
      const errors: { error: unknown; stack: string | undefined }[] = [], observer = h.d1 ? observeRecoveryDriver(h) : null
      const native: Native = observer?.native ?? { pool: { async connect() {
        const client = await h.pool!.connect()
        return new Proxy(client, { get(target, key) {
          if (key === 'query') return async (sql: string, parameters?: unknown[]) => {
            try { return await target.query(sql, parameters) }
            catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        } })
      } } }
      try {
        const error: unknown = await factory(native).authorizeTransfer(transfer).catch(failure => failure)
        const actual = observer ? observer.errors[0] : errors[0]
        expect(actual?.stack).toBeTruthy(); expect(error).toBe(actual?.error)
        expect(error instanceof Error ? error.stack : undefined).toBe(actual?.stack)
      } finally { await h.database.execute('ALTER TABLE transfer_hidden_uploads RENAME TO uploads') }
      expect(await snapshot(h)).toEqual(before)
      expect((await factory(h).authorizeTransfer(transfer)).kind).toBe('authorized')
    })
  })
})
it('PG实际连接在owner锁后重核已提交封禁，旧registered历史不授外发权限', async () => {
  await using('postgres', async h => {
    const before = await snapshot(h), holder = await h.pool!.connect()
    let connection: PoolClient | undefined, handedOff = false, settled: Promise<unknown> | undefined
    try {
      connection = await h.pool!.connect()
      const pid = (await connection.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      await holder.query('BEGIN'); await holder.query("SELECT id FROM users WHERE id='owner' FOR UPDATE")
      const pending = factory({ pool: { connect: async () => {
        if (!connection) throw new Error('Missing actual connection'); return connection
      } } }).authorizeTransfer(transfer)
      handedOff = true; settled = pending.then(value => ({ value }), error => ({ error }))
      await expect.poll(async () => (await h.pool!.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [pid])).rows[0]!.waiting,
      { timeout: 5_000 }).toBe(1)
      await holder.query("UPDATE users SET status='banned' WHERE id='owner'"); await holder.query('COMMIT')
      expect(await pending).toEqual({ kind: 'ineligible' })
      expect(await snapshot(h)).toEqual({ ...before, users: before.users.map(row => row.id === 'owner' ? { ...row, status: 'banned' } : row) })
    } finally {
      try { await holder.query('ROLLBACK') } finally { holder.release(); if (!handedOff) connection?.release(); await settled }
    }
  })
})
for (const sql of ["UPDATE generations SET removed_at='removed-after-read' WHERE id='generation'",
  "UPDATE generation_scene_files SET retired_at='retired',file_name=NULL,media_type=NULL,byte_length=NULL,sha256=NULL,raw_body=NULL,ready_checked_at=NULL"])
  it(`D1实际预读后提交失效，最终原生SELECT不得授权:${sql}`, async () => {
    await using('d1', async h => {
      const db = h.d1!, prepare = db.prepare.bind(db)
      let entered = false, release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      vi.spyOn(db, 'prepare').mockImplementation(query => {
        const statement = prepare(query)
        if (!query.includes('SELECT f.*,s.continuation_body AS frozen_continuation')) return statement
        const bind = statement.bind.bind(statement)
        vi.spyOn(statement, 'bind').mockImplementation((...args) => {
          const bound = bind(...args), first = bound.first.bind(bound)
          vi.spyOn(bound, 'first').mockImplementation(async function<T = unknown>(column?: string): Promise<T | null> {
            const result = column === undefined ? await first<T>() : await first<T>(column)
            entered = true; await gate; return result
          })
          return bound
        })
        return statement
      })
      const pending = factory(h).authorizeTransfer(transfer), settled = pending.then(value => ({ value }), error => ({ error }))
      try {
        await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
        await h.database.execute(sql); const before = await snapshot(h)
        release(); expect(await pending).toEqual({ kind: 'ineligible' }); expect(await snapshot(h)).toEqual(before)
      } finally { release(); await settled; vi.restoreAllMocks() }
    })
  })
