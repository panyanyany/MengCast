import { describe, expect, it } from 'vitest'
import { deletedEmailHash } from '../../src/server/auth'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { setupMediaRetentionInheritanceFixture, expectedRetentionInheritedTargets } from './media-retention-inheritance-fixture'
import { expectedRetentionCapture } from './media-retention-inheritance-contract'
import { seedDeletionIdentity, expectedDeletion, deletionSnapshot } from './media-retention-deletion-support'
import { assertRetentionRaceSnapshot } from './media-retention-race-support'

for (const backend of ['d1', 'postgres'] as const) {
  describe(`${backend}来源实际注销后继承上传到期责任`, () => {
    for (const sourceHash of [null, 'known-hash', '']) {
      it(`hash=${String(sourceHash)}保留冻结键，注销后不捕获虚构成片`, async () => {
        const f = await setupMediaRetentionInheritanceFixture(backend, sourceHash, sourceHash === '' ? '' : undefined)
        try {
          const before = await seedDeletionIdentity(f)
          for (const userId of [f.ids.owner, f.ids.otherOwner]) {
            expect(before.sessions.filter(row => row.user_id === userId)).toHaveLength(1)
            expect(before.email_outbox.filter(row => row.user_id === userId)).toHaveLength(1)
          }
          expect(before.users.find(row => row.id === f.ids.owner)).toMatchObject({ name: '原姓名',
            avatar_url: 'https://example.com/avatar.png', google_sub: 'retention-google-owner', credits: 10 })
          const deletion = f.h.d1 ? createD1AccountDeletionStore(f.h.d1) : createPostgresAccountDeletionStore(f.h.pool!)
          // 使用真实身份预检和独立注销时间，财务回收与来源删除必须由原生事务完成。
          const identity = await deletion.preflight(f.ids.owner)
          expect(identity).toEqual({ id: f.ids.owner, email: 'owner@example.com',
            google_sub: 'retention-google-owner', status: 'active' })
          const now = '2035-02-11T12:00:00.000Z'
          const hash = await deletedEmailHash({ SESSION_SECRET: 'retention-deletion-secret' }, identity.email)
          await deletion.commit({ expected: identity, emailHash: hash, now })
          const deleted = expectedDeletion(before, f.ids.owner, hash, now)
          const observed = { ...f, snapshot: () => deletionSnapshot(f) }
          const keys = Object.values(f.keys)
          await assertRetentionRaceSnapshot(observed, deleted, keys)

          // 来源已不存在，只有donor的冻结上传责任可继承；原目标仍保持live=1。
          const targets = expectedRetentionInheritedTargets(f.source.key).filter(row => row.kind === 'upload')
          const operation = { ...f.operation, status: 'prepared', prepared_at: f.captureNow }
          const factory = () => f.h.d1 ? createD1MediaCleanupCaptureStore(f.h.d1)
            : createPostgresMediaCleanupCaptureStore(f.h.pool!)
          expect(await factory().captureReport(f.captureCommand)).toEqual({ kind: 'prepared', operation, targets })
          const captured = expectedRetentionCapture(f, deleted, targets)
          await assertRetentionRaceSnapshot(observed, captured, keys)
          // 新工厂重放不依赖已删除来源，也不能重新写入账务、目标或阻断记录。
          expect(await factory().captureReport({ ...f.captureCommand, now: '2035-02-13T00:00:00.000Z' }))
            .toEqual({ kind: 'existing', operation, targets })
          await assertRetentionRaceSnapshot(observed, captured, keys)
        } finally {
          await f.h.close()
        }
      })
    }
  })
}
