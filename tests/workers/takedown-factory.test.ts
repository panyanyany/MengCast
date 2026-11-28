import { describe, expect, it } from 'vitest'
import { createWorkersTakedownResolutionDependencies } from '../../src/server/platform/workers-takedown'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { applyTakedownResolutionEffects } from '../../src/server/takedown-resolution-effects'
import { setupTakedownRuntimeFixture } from './takedown-runtime-fixture'
import { seedTakedownRecovery, recoveryIds as id, recoveryKeys as keys,
  recoveryNotes, recoveryDigest } from './takedown-recovery-seed'

type Snapshot = Awaited<ReturnType<Awaited<ReturnType<typeof seedTakedownRecovery>>['snapshot']>>
/** 稳定键排序不依赖随机行ID；完整行仍参与独立预期核对。 */
function sorted(state: Snapshot) {
  return { ...state,
    credit_ledger: [...state.credit_ledger].sort((a, b) => String(a.idempotency_key).localeCompare(String(b.idempotency_key))),
    email_outbox: [...state.email_outbox].sort((a, b) => String(a.dedupe_key).localeCompare(String(b.dedupe_key))),
  }
}

/** 未配置只入skipped箱，不触发Cloudflare或Resend外发；时间是领域真实时钟。 */
function expectedEmail(reportId: string, owner = false) {
  return {
    id: expect.stringMatching(/^eml_/), dedupe_key: owner ? `content_removed:${reportId}:${id.owner}` : `takedown_resolved:${reportId}`,
    template: owner ? 'content_removed' : 'takedown_resolved',
    to_email: owner ? 'runtime-owner@example.test' : 'runtime-reporter@example.test',
    user_id: owner ? id.owner : null, locale: 'en',
    params: JSON.stringify(owner ? { reportId, videos: 2 } : { reportId, outcome: reportId === id.remove ? 'removed' : 'rejected' }),
    subject: null, status: 'skipped', attempts: 0, next_attempt_at: expect.any(String),
    provider_message_id: null, last_error: 'email_not_configured', created_at: expect.any(String), sent_at: null,
    delivery_claim: null,
  }
}

/** 每次真实R2读取均用新流；只断言目标键删除，隔离媒体及原备份始终保留。 */
async function assertPhysical(env: Env, backupKey: string, removed: boolean) {
  for (const [name, key] of Object.entries(keys)) {
    const object = await env.MEDIA.get(key)
    if (removed && ['upload', 'output', 'poster'].includes(name)) expect(object).toBeNull()
    else expect(await object?.text()).toBe(name === 'upload' ? 'abc' : name)
  }
  expect(await (await env.MEDIA.get(backupKey))?.text()).toBe('runtime-existing-backup-marker')
}

describe('完整真实Workers Env的生产下架工厂（Node调用，不代表新builtHTTP/Cron）', () => {
  for (const action of ['remove', 'reject'] as const) it(`${action}真实领域/审计/未配置通知及existing零重复`, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      const seed = await seedTakedownRecovery(f.env)
      const before = await seed.snapshot(), now = new Date().toISOString()
      const deps = createWorkersTakedownResolutionDependencies(f.env)
      expect(deps.resolution.refund.failure).toBe(deps.resolution.refund.history)
      expect(deps.effects.notifications.email.config()).toBeNull()
      // 桥接读取真实R2 body、size和httpMetadata；领域随后重新读取未知hash原图。
      const object = await deps.resolution.objects.get(keys.upload)
      expect(object?.size).toBe(3)
      expect(object?.contentType).toBe('image/png')
      expect(await new Response(object?.body).text()).toBe('abc')
      expect(await deps.resolution.objects.get('runtime-recovery/missing')).toBeNull()
      const command = { reportId: id[action], action, generationId: null,
        adminId: 'later-admin', note: '后来请求不得重写冻结说明', now }
      const result = await resolveTakedown(deps.resolution, command)
      expect(result).toMatchObject({ kind: 'completed', action,
        operation: { admin_id: id.admin, resolution_note: recoveryNotes[action],
          source_id: action === 'remove' ? id.source : null, status: 'completed' } })
      if (action === 'remove') expect(result).toMatchObject({ generations: 2, uploads: 1,
        blocked: true, owners: [{ userId: id.owner, videos: 2 }] })
      const expected: Snapshot = { ...before,
        media_cleanup_operations: before.media_cleanup_operations.map(row => row.report_id === id[action]
          ? { ...row, status: 'completed', completed_at: now,
            ...(action === 'remove' ? { sha256: recoveryDigest, prepared_at: now } : {}) } : row),
        takedown_requests: before.takedown_requests.map(row => row.id === id[action]
          ? { ...row, status: action === 'remove' ? 'removed' : 'rejected', resolved_at: now,
            resolved_by: id.admin, resolution_note: recoveryNotes[action] } : row),
      }
      if (action === 'remove') {
        expected.users = before.users.map(row => row.id === id.owner ? { ...row, credits: 20 } : row)
        expected.credit_grants = before.credit_grants.map(row => row.user_id === id.owner ? { ...row, remaining: 20 } : row)
        expected.credit_ledger = [...before.credit_ledger, { id: expect.stringMatching(/^led_/), user_id: id.owner,
          delta: 10, reason: 'generation_refund', ref_id: id.source, idempotency_key: `generation_refund:${id.source}`,
          note: 'content_removed', created_at: now }]
        expected.uploads = before.uploads.map(row => row.id === id.upload ? { ...row, expired_at: now } : row)
        expected.generations = before.generations.map(row => row.id === id.isolated ? row : {
          ...row, removed_at: now, updated_at: now, output_r2_key: null, share_poster_key: null,
          ...(row.id === id.source ? { status: 'failed', refunded: 1, completed_at: now,
            error_code: 'content_removed', error_message: 'Removed after a takedown request' } : {}),
        })
        expected.blocked_media = [{ sha256: recoveryDigest, takedown_id: id.remove, created_at: now }]
        const common = { operation_id: `report:${id.remove}`, user_id: id.owner, captured_live: 1 }
        expected.media_cleanup_targets = [
          { ...common, kind: 'generation', target_id: id.finished, r2_key: keys.output,
            poster_key: keys.poster, refund_required: 0, notify_owner: 1 },
          { ...common, kind: 'generation', target_id: id.source, r2_key: null,
            poster_key: null, refund_required: 1, notify_owner: 1 },
          { ...common, kind: 'upload', target_id: id.upload, r2_key: keys.upload,
            poster_key: null, refund_required: 0, notify_owner: 0 },
        ]
      }
      // 原始快照按JSON排序；目标顺序独立固定，比较时只按目标身份归一。
      const targetSort = (rows: Record<string, unknown>[]) => [...rows].sort((a, b) =>
        `${a.kind}:${a.target_id}`.localeCompare(`${b.kind}:${b.target_id}`))
      const committed = await seed.snapshot()
      expect({ ...sorted(committed), media_cleanup_targets: targetSort(committed.media_cleanup_targets) })
        .toEqual({ ...sorted(expected), media_cleanup_targets: targetSort(expected.media_cleanup_targets) })
      await assertPhysical(f.env, f.todayBackupKey, action === 'remove')
      const auditId = `aud_workers_${action}`
      await applyTakedownResolutionEffects(deps.effects, result, { auditId, now })
      expected.admin_audit = [{ id: auditId, admin_user_id: id.admin, action: `takedown.${action === 'remove' ? 'removed' : 'rejected'}`,
        target_type: 'takedown', target_id: id[action], created_at: now,
        detail: JSON.stringify({ generationId: action === 'remove' ? id.source : null, note: recoveryNotes[action],
          ...(action === 'remove' ? { generations: 2, uploads: 1, blocked: true } : {}) }) }]
      expected.email_outbox = action === 'remove'
        ? [expectedEmail(id.remove, true), expectedEmail(id.remove)] : [expectedEmail(id.reject)]
      const notified = await seed.snapshot()
      expect({ ...sorted(notified), media_cleanup_targets: targetSort(notified.media_cleanup_targets) })
        .toEqual({ ...sorted(expected), media_cleanup_targets: targetSort(expected.media_cleanup_targets) })
      const replay = await resolveTakedown(deps.resolution, { ...command, adminId: 'third-admin', now: new Date().toISOString() })
      expect(replay.kind).toBe('existing')
      await applyTakedownResolutionEffects(deps.effects, replay, { auditId: 'aud_unused', now })
      expect(await seed.snapshot()).toEqual(notified)
      await assertPhysical(f.env, f.todayBackupKey, action === 'remove')
    } finally { await f.close() }
  })
})
