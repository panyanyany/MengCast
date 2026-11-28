import { expect } from 'vitest'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import type { RetentionRaceSnapshot } from './media-retention-race-support'

type Fixture = Awaited<ReturnType<typeof setupMediaRetentionFixture>>

/** 非金融合法种子使匿名化、会话撤销、通知清除和隔离保留都有真实非空观察对象。 */
export async function seedDeletionIdentity(f: Fixture) {
  const p = (index: number) => f.h.d1 ? '?' : `$${index}`
  await f.h.database.execute(`UPDATE users SET name=${p(1)},avatar_url=${p(2)},google_sub=${p(3)} WHERE id=${p(4)}`,
    ['原姓名', 'https://example.com/avatar.png', 'retention-google-owner', f.ids.owner])
  for (const userId of [f.ids.owner, f.ids.otherOwner]) {
    await f.h.database.execute(`INSERT INTO sessions(id,user_id,created_at,expires_at,user_agent,ip)
      VALUES (${p(1)},${p(2)},${p(3)},${p(4)},${p(5)},${p(6)})`,
    [`session:${userId}`, userId, f.now, '2035-03-01T00:00:00.000Z', 'retention-test', '127.0.0.1'])
    await f.h.database.execute(`INSERT INTO email_outbox
      (id,dedupe_key,template,to_email,user_id,locale,params,next_attempt_at,created_at)
      VALUES (${p(1)},${p(2)},'welcome',${p(3)},${p(4)},'en','{}',${p(5)},${p(6)})`,
    [`mail:${userId}`, `mail:${userId}`, `${userId}@example.com`, userId, f.now, f.now])
  }
  return f.snapshot()
}

/** 独立允许变更是本人匿名化、来源删除、余额回收和墓碑；旧金融历史完整保留。 */
export function expectedDeletion(before: RetentionRaceSnapshot, owner: string, hash: string, now: string): RetentionRaceSnapshot {
  const grants = before.credit_grants.filter(row => row.user_id === owner)
  expect(grants).toHaveLength(1)
  expect(grants[0].remaining).toBe(10)
  return {
    ...before,
    users: before.users.map(row => row.id === owner ? { ...row, credits: 0, status: 'deleted',
      email: `deleted+${owner}@deleted.invalid`, name: null, avatar_url: null, google_sub: null } : row),
    uploads: before.uploads.filter(row => row.user_id !== owner),
    generations: before.generations.filter(row => row.user_id !== owner),
    sessions: before.sessions.filter(row => row.user_id !== owner),
    email_outbox: before.email_outbox.filter(row => row.user_id !== owner),
    deleted_accounts: [...before.deleted_accounts, { email_hash: hash, deleted_at: now }],
    credit_grants: before.credit_grants.map(row => row.id === grants[0].id ? { ...row, remaining: 0 } : row),
    credit_allocations: [...before.credit_allocations,
      { ledger_key: `account_deleted:${owner}`, grant_id: grants[0].id, amount: 10 }],
    credit_ledger: [...before.credit_ledger, { id: '<generated-ledger-id>', user_id: owner,
      delta: -10, reason: 'account_deleted', ref_id: null, idempotency_key: `account_deleted:${owner}`,
      note: null, created_at: now }],
  }
}

/** 仅格式检查后归一化随机新流水ID；不读取actual业务值构造期望。 */
export async function deletionSnapshot(f: Fixture) {
  const actual = await f.snapshot(), key = `account_deleted:${f.ids.owner}`
  const added = actual.credit_ledger.filter(row => row.idempotency_key === key)
  expect(added).toHaveLength(1)
  expect(added[0].id).toMatch(/^led_[A-Za-z0-9_-]+$/)
  return { ...actual, credit_ledger: actual.credit_ledger.map(row => row.idempotency_key === key
    ? { ...row, id: '<generated-ledger-id>' } : row) }
}

