import { expect, it } from 'vitest'
import { S3ServiceException } from '@aws-sdk/client-s3'
import { createPostgresTakedownResolutionDependencies } from '../../src/server/platform/postgres-takedown-resolution'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { applyTakedownResolutionEffects } from '../../src/server/takedown-resolution-effects'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { setupTakedownResolutionFixture, resolutionSnapshot } from './takedown-resolution-fixture'
import { assertResolutionRemoved } from './takedown-resolution-action-contract'
import { expectedResolutionAudit, resolutionEmailView } from './takedown-resolution-effects-fixture'

const identity = { auditId: 'aud_pg_sdk', now: '2035-02-02T00:00:00.000Z' }
const remaining = ['uploads/isolated', 'outputs/isolated', 'posters/isolated']
const targets = ['uploads/frozen', 'outputs/final', 'outputs/poster']
/** 复用真实PG准入/举报种子，所有物理读删都用实际SDK，不调用受控bucket执行决议。 */
async function setup() {
  const f = await setupTakedownResolutionFixture('postgres')
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  try {
    s3 = await createAccountS3Fixture()
    for (const key of [...targets, ...remaining]) await s3.storage.put(key, new Response('abc').body!, 'application/octet-stream')
    s3.requests.length = 0
    const storage = s3, errors: { error: unknown; stack: string | undefined }[] = []
    const objects = { get: storage.storage.get,
      async delete(key: string) {
        try { await storage.storage.delete(key) }
        catch (error) { errors.push({ error, stack: error instanceof Error ? error.stack : undefined }); throw error }
      } }
    const notifications = createNativeNotifications(f.h.pool!, { email: { siteUrl: 'https://fixture.example' },
      adminEmails: '', chatWebhookUrl: undefined })
    const input = { database: f.h.pool!, objects, notifications }
    const create = () => createPostgresTakedownResolutionDependencies(input)
    return { ...f, s3: storage, input, errors, create,
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
        return { ...await resolutionSnapshot(f.h), media_gc_state: await f.h.database.query<Record<string, unknown>>('SELECT * FROM media_gc_state ORDER BY prefix'), generation_submissions:
          await f.h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await f.h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      },
      async close() { try { await storage.close() } finally { await f.h.close() } } }
  } catch (error) {
    try { try { await s3?.close() } finally { await f.h.close() } }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Takedown fixture setup and cleanup failed', { cause: cleanupError }) }
    throw error
  }
}

it('PG真实SDK remove→原路退款→审计/完整通知，completed新实例重放零物理权限', async () => {
  const f = await setup()
  try {
    const combined = f.create(), before = await f.snapshot()
    expect(Object.keys(before)).toHaveLength(19)
    expect(combined.resolution.objects).toBe(f.input.objects)
    expect(combined.effects.notifications).toBe(f.input.notifications)
    expect(combined.resolution.refund.failure).toBe(combined.resolution.refund.history)
    const result = await resolveTakedown(combined.resolution, f.command)
    // 复用完整独立DB期望；物理观察仅透明投影真正SDK请求/对象集合，绝不假执行删除。
    await assertResolutionRemoved({ ...f, bucket: { ...f.bucket,
      gets: f.s3.requests.filter(r => r.method === 'GET').map(r => r.key),
      deleted: f.s3.requests.filter(r => r.method === 'DELETE').map(r => r.key), present: new Set(f.s3.objects.keys()) } }, result)
    expect(f.s3.requests.every(r => r.signed)).toBe(true)
    const committed = await f.snapshot()
    expect(committed.generation_submissions).toEqual(before.generation_submissions)
    expect(committed.generation_scene_files).toEqual(before.generation_scene_files)
    await applyTakedownResolutionEffects(combined.effects, result, identity)
    expect(await f.h.database.query('SELECT * FROM admin_audit ORDER BY id')).toEqual([
      expectedResolutionAudit(identity, { generationId: 'source', note: '处理说明', generations: 2, uploads: 1, blocked: true }) ])
    expect((await f.h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key')).map(resolutionEmailView)).toEqual([
      { key: 'content_removed:resolution:owner', template: 'content_removed', to: 'owner@example.com', userId: 'owner', locale: 'en',
        params: { reportId: 'resolution', videos: 2 }, status: 'skipped', attempts: 0 },
      { key: 'takedown_resolved:resolution', template: 'takedown_resolved', to: 'reporter@example.com', userId: null, locale: 'en',
        params: { reportId: 'resolution', outcome: 'removed' }, status: 'skipped', attempts: 0 } ])
    const done = await f.snapshot(), requests = f.s3.requests.length
    const next = f.create(), replay = await resolveTakedown(next.resolution, { ...f.command, adminId: 'later', note: 'later' })
    expect(replay.kind).toBe('existing'); await applyTakedownResolutionEffects(next.effects, replay, identity)
    expect(await f.snapshot()).toEqual(done); expect(f.s3.requests).toHaveLength(requests)
    expect(new Set(f.s3.objects.keys())).toEqual(new Set(remaining))
  } finally { await f.close() }
})
it('实际SDK删除失败保prepared责任/已提交退款，原Error-stack透传；新实例恢复不重复退款', async () => {
  const f = await setup()
  try {
    f.s3.failDeletes(true); const combined = f.create(); let failure: unknown
    try { await resolveTakedown(combined.resolution, f.command) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(S3ServiceException); expect(f.errors).toHaveLength(1)
    expect(failure).toBe(f.errors[0]!.error); expect(failure instanceof Error ? failure.stack : undefined).toBe(f.errors[0]!.stack)
    expect(f.errors[0]!.stack).toBeTruthy()
    expect(await combined.resolution.query.findByReport('resolution')).toMatchObject({ status: 'prepared' })
    expect(await f.h.read({ userId: 'owner', orderId: 'order', generationId: 'source' }))
      .toEqual({ balance: 20, ledger: 20, grants: 20, order: 'pending', generation: 'failed' })
    expect(new Set(f.s3.objects.keys())).toEqual(new Set([...targets, ...remaining]))
    expect(await f.h.database.query('SELECT * FROM admin_audit')).toEqual([])
    expect(await f.h.database.query('SELECT * FROM email_outbox')).toEqual([])
    f.s3.failDeletes(false); const resumed = f.create(), result = await resolveTakedown(resumed.resolution, f.command)
    expect(result).toMatchObject({ kind: 'completed', action: 'remove' })
    await applyTakedownResolutionEffects(resumed.effects, result, identity)
    expect(await f.h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'"))
      .toEqual([{ delta: 10, idempotency_key: 'generation_refund:source' }])
    expect(new Set(f.s3.objects.keys())).toEqual(new Set(remaining))
    expect(await f.h.database.query('SELECT id FROM admin_audit')).toEqual([{ id: identity.auditId }])
    expect(await f.h.database.query('SELECT dedupe_key FROM email_outbox ORDER BY dedupe_key'))
      .toEqual([{ dedupe_key: 'content_removed:resolution:owner' }, { dedupe_key: 'takedown_resolved:resolution' }])
  } finally { await f.close() }
})
it('reject无对象GET/DELETE及退款；原生审计与举报人通知，不误发作者下架通知', async () => {
  const f = await setup()
  try {
    const before = await f.snapshot(), combined = f.create()
    const result = await resolveTakedown(combined.resolution, { ...f.command, action: 'reject' })
    expect(result).toMatchObject({ kind: 'completed', action: 'reject' }); expect(f.s3.requests).toEqual([])
    const after = await f.snapshot()
    for (const table of Object.keys(before).filter(k => !['media_cleanup_operations', 'takedown_requests'].includes(k))) expect(after[table]).toEqual(before[table])
    await applyTakedownResolutionEffects(combined.effects, result, identity)
    expect(await f.h.database.query('SELECT * FROM admin_audit')).toEqual([
      expectedResolutionAudit(identity, { generationId: 'source', note: '处理说明' }, { outcome: 'rejected' }) ])
    expect(await f.h.database.query('SELECT dedupe_key,template,status FROM email_outbox'))
      .toEqual([{ dedupe_key: 'takedown_resolved:resolution', template: 'takedown_resolved', status: 'skipped' }])
    expect(new Set(f.s3.objects.keys())).toEqual(new Set([...targets, ...remaining]))
  } finally { await f.close() }
})
