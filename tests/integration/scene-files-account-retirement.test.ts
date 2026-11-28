import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import type { SceneFileClaimCommand, SceneFilePrepareCommand } from '../../src/server/generations/scene-file-store'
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

import { deleteAccount } from '../../src/server/account-deletion'
import { deletedEmailHash } from '../../src/server/auth'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'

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
    generation_scene_files: await h.database.query('SELECT * FROM generation_scene_files ORDER BY generation_id'),
    credit_ledger: await h.database.query('SELECT * FROM credit_ledger ORDER BY idempotency_key'),
    credit_allocations: await h.database.query('SELECT * FROM credit_allocations ORDER BY ledger_key,grant_id') }
}
const claim: SceneFileClaimCommand = { generation_id: 'generation', file_plan_id: 'file-plan',
  auth_identity: 'fixture-version', claim_token: 'register-once', now: '2035-06-01T00:00:02.000Z' }
const receipt = { ...claim, file_id: 'remote-file' }
const proof = { ...receipt, remote_status: 'ready' as const, expires_at: Date.UTC(2035, 5, 1, 0, 10) / 1000,
  checked_at: '2035-06-01T00:00:03.000Z', now: '2035-06-01T00:00:03.000Z' }
type Phase = 'prepared' | 'registering' | 'unknown' | 'registered' | 'ready'
/** 逐步走真实scene及Files状态机；不以手工retired更新冒充注销。 */
async function setup(backend: 'd1' | 'postgres', phase: Phase) {
  const h = await setupInitialSubmission(backend, true)
  try {
    const initial = { ...initialPlan(true), continuation_body: continuation }
    const plans = h.d1 ? createD1GenerationSubmissionStore(h.d1) : createPostgresGenerationSubmissionStore(h.pool!)
    await plans.prepare(initial)
    const start = h.d1 ? createD1GenerationStartStore(h.d1) : createPostgresGenerationStartStore(h.pool!)
    await start.startPrepared({ generation_id: 'generation', stage: 'scene', plan_id: 'plan', claim_token: 'initial-token', now })
    const receipts = h.d1 ? createD1SubmissionReceiptStore(h.d1) : createPostgresSubmissionReceiptStore(h.pool!)
    await receipts.recordReceipt({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token',
      requestId: 'scene-remote', resultMeta: '{"stage":"scene"}', now })
    const application = h.d1 ? createD1SubmissionApplicationStore(h.d1) : createPostgresSubmissionApplicationStore(h.pool!)
    await application.applyAccepted({ generationId: 'generation', stage: 'scene', planId: 'plan', claimToken: 'initial-token', now })
    const files = factory(h)
    // 别人的Files也走真实父链准备，证明注销不能误清同表其他责任。
    const otherContinuation = continuation.replace('"generationId":"generation"', '"generationId":"other-generation"')
    await plans.prepare({ ...initial, generation_id: 'other-generation', user_id: 'other', plan_id: 'other-plan',
      idempotency_key: 'other-generation:scene', continuation_body: otherContinuation })
    await start.startPrepared({ generation_id: 'other-generation', stage: 'scene', plan_id: 'other-plan', claim_token: 'other-token', now })
    await receipts.recordReceipt({ generationId: 'other-generation', stage: 'scene', planId: 'other-plan', claimToken: 'other-token',
      requestId: 'other-scene', resultMeta: '{"stage":"scene"}', now })
    await application.applyAccepted({ generationId: 'other-generation', stage: 'scene', planId: 'other-plan', claimToken: 'other-token', now })
    expect((await files.prepare({ ...command, generation_id: 'other-generation', user_id: 'other', file_plan_id: 'other-file-plan',
      scene_plan_id: 'other-plan', scene_request_id: 'other-scene', files_key: 'other-generation:scene-file',
      expected_continuation_body: otherContinuation })).kind).toBe('prepared')
    expect((await files.prepare(command)).kind).toBe('prepared')
    if (phase !== 'prepared') expect((await files.claim(claim)).kind).toBe('claimed')
    if (phase === 'unknown') expect((await files.markUnknown(claim)).kind).toBe('marked')
    if (phase === 'registered' || phase === 'ready') expect((await files.recordReceipt(receipt)).kind).toBe('recorded')
    if (phase === 'ready') expect((await files.recordReady(proof)).kind).toBe('recorded')
    await h.database.execute("UPDATE users SET name='私人姓名',avatar_url='https://private.example/avatar',google_sub='private-sub' WHERE id='owner'")
    await h.database.execute("INSERT INTO sessions(id,user_id,created_at,expires_at,user_agent,ip) VALUES ('owner-session','owner','2035-01-01','2099-01-01','private-agent','192.0.2.1'),('other-session','other','2035-01-01','2099-01-01','other-agent','192.0.2.2')")
    const email = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
    await email.enqueue({ rows: [{ id: 'private-mail', dedupeKey: 'private-mail', template: 'generation_failed',
      toEmail: 'owner@example.test', userId: 'owner', locale: 'en', params: '{"generationId":"generation"}' }], configured: false, now })
    const deletion = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
    const objects = new Set(['uploads/owner/private', 'outputs/owner/private', 'uploads/other/keep'])
    let committedAt = ''
    const run = () => deleteAccount({ store: { preflight: deletion.preflight,
      async commit(c) { committedAt = c.now; await deletion.commit(c) } }, sessionSecret: 'retirement-secret', media: {
      async list({ prefix }) { return { keys: [...objects].filter(k => k.startsWith(prefix)) } },
      async deleteMany(keys) { for (const key of keys) objects.delete(key) },
    } }, 'owner')
    return { h, files, objects, run, time: () => committedAt, close: () => h.close() }
  } catch (error) { await h.close(); throw error }
}
/** 完整十九表允许变化由真实注销前状态和命令构造，随机流水ID仅放宽ID。 */
async function expectedDeleted(before: Record<string, Record<string, unknown>[]>, time: string): Promise<Record<string, Record<string, unknown>[]>> {
  const ownerGrant = before.credit_grants.find(row => row.user_id === 'owner')!
  const key = 'account_deleted:owner'
  return { ...before,
    users: before.users.map(row => row.id === 'owner' ? { ...row, email: 'deleted+owner@deleted.invalid',
      name: null, avatar_url: null, google_sub: null, status: 'deleted', credits: 0 } : row),
    generations: before.generations.filter(row => row.user_id !== 'owner'),
    uploads: before.uploads.filter(row => row.user_id !== 'owner'),
    sessions: before.sessions.filter(row => row.user_id !== 'owner'),
    email_outbox: before.email_outbox.filter(row => row.user_id !== 'owner'),
    credit_grants: before.credit_grants.map(row => row.user_id === 'owner' ? { ...row, remaining: 0 } : row),
    credit_ledger: [...before.credit_ledger, { id: expect.any(String), user_id: 'owner', delta: -10,
      reason: 'account_deleted', ref_id: null, idempotency_key: key, note: null, created_at: time }]
      .sort((a,b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    credit_allocations: [...before.credit_allocations, { ledger_key: key, grant_id: ownerGrant.id, amount: 10 }]
      .sort((a,b) => String(a.ledger_key).localeCompare(String(b.ledger_key)) || String(a.grant_id).localeCompare(String(b.grant_id))),
    deleted_accounts: [...before.deleted_accounts, { email_hash: await deletedEmailHash({ SESSION_SECRET: 'retirement-secret' }, 'owner@example.test'), deleted_at: time }],
    generation_submissions: before.generation_submissions.map(row => row.user_id === 'owner'
      ? { ...row, endpoint: null, raw_body: null, continuation_body: null, result_meta: null, retired_at: time, updated_at: time } : row),
    generation_scene_files: before.generation_scene_files.map(row => row.user_id === 'owner'
      ? { ...row, file_name: null, media_type: null, byte_length: null, sha256: null, raw_body: null,
        ready_checked_at: null, retired_at: time, updated_at: time } : row),
  }
}
for (const backend of ['d1','postgres'] as const) describe(`${backend} 实际注销退休Files`, () => {
  for (const phase of ['prepared','registering','unknown','registered','ready'] as const) it(`${phase}清PII但保远端责任；迟到收据不授传输/ready`, async () => {
    const f = await setup(backend, phase)
    try {
      const before = await snapshot(f.h)
      expect(Object.keys(before)).toHaveLength(19)
      await f.run()
      const expected = await expectedDeleted(before, f.time())
      expect(await snapshot(f.h)).toEqual(expected)
      expect(f.objects).toEqual(new Set(['uploads/other/keep']))
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
        .toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: null })
      expect(await f.h.read({ userId: 'other', orderId: 'missing', generationId: 'other-generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10, generation: 'processing' })
      const late = { ...receipt, now: '2035-06-03T00:00:00.000Z' }
      expect(await f.files.recordReceipt(late)).toEqual({ kind: phase === 'prepared' ? 'not_matched'
        : phase === 'registered' || phase === 'ready' ? 'existing' : 'recorded' })
      if (phase === 'registering' || phase === 'unknown') expected.generation_scene_files = expected.generation_scene_files
        .map(row => row.user_id === 'owner' ? { ...row, file_id: 'remote-file', phase: 'registered', updated_at: late.now } : row)
      expect(await snapshot(f.h)).toEqual(expected)
      expect(await f.files.claim({ ...claim, now: late.now })).toEqual({ kind: 'ineligible' })
      expect(await f.files.authorizeTransfer(late)).toEqual({ kind: 'ineligible' })
      expect(await f.files.recordReady(proof)).toEqual({ kind: 'ineligible' })
      expect(await f.files.prepare(command)).toEqual({ kind: 'ineligible' })
      expect(await snapshot(f.h)).toEqual(expected)
    } finally { await f.close() }
  })
  it('注销尾约束失败整表回滚，Files不先退休；媒体真实已删不伪回滚', async () => {
    const f = await setup(backend, 'ready')
    try {
      if (f.h.d1) await f.h.database.execute("CREATE TRIGGER files_delete_failure BEFORE UPDATE ON users WHEN NEW.status='deleted' BEGIN SELECT RAISE(ABORT,'files_delete_failure'); END")
      else await f.h.database.execute("ALTER TABLE users ADD CONSTRAINT files_delete_failure CHECK(status!='deleted')")
      const before = await snapshot(f.h)
      await expect(f.run()).rejects.toThrow('files_delete_failure')
      expect(await snapshot(f.h)).toEqual(before)
      expect(f.objects).toEqual(new Set(['uploads/other/keep']))
    } finally { await f.close() }
  })
})
