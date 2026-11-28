import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { ledgerStatements } from '#/server/credits'
import { handleDeadLetter } from '#/server/jobs'
import { createD1GenerationCreateStore } from '#/server/platform/database/d1-generation-create-store'
import { d1Shim, migrate } from './d1-sqlite'

it('死信返回真实退款赢家，重放返回false且三账和失败邮件只写一次', async () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    migrate(sqlite)
    const DB = d1Shim(sqlite) as unknown as D1Database, now = new Date().toISOString()
    sqlite.prepare('INSERT INTO users(id,email,created_at) VALUES (?,?,?)').run('owner', 'owner@example.test', now)
    sqlite.prepare(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at)
      VALUES ('upload','owner','uploads/owner/original','image/png',1,'ready',?)`).run(now)
    // 经真实积分入账和准入扣费，不伪造任务或直接修改余额。
    await DB.batch(ledgerStatements(DB, { userId: 'owner', delta: 3, reason: 'purchase', idempotencyKey: 'seed:owner' }, now))
    await createD1GenerationCreateStore(DB).create({ id: 'generation', userId: 'owner', uploadId: 'upload',
      templateId: 'default', durationId: 'short', durationSeconds: 5, creditsCost: 1,
      provider: 'mock', providerMeta: null, dailyCap: 0, now })
    const env = { DB, SITE_URL: 'https://fixture.example' } as unknown as Env
    expect(await handleDeadLetter(env, { kind: 'poll', generationId: 'generation' })).toBe(true)
    expect(await handleDeadLetter(env, { kind: 'poll', generationId: 'generation' })).toBe(false)
    expect(sqlite.prepare("SELECT credits FROM users WHERE id='owner'").get()).toEqual({ credits: 3 })
    expect(sqlite.prepare("SELECT SUM(remaining) AS credits FROM credit_grants WHERE user_id='owner'").get()).toEqual({ credits: 3 })
    expect(sqlite.prepare("SELECT SUM(delta) AS credits FROM credit_ledger WHERE user_id='owner'").get()).toEqual({ credits: 3 })
    expect(sqlite.prepare("SELECT idempotency_key FROM credit_ledger WHERE reason='generation_refund'").all())
      .toEqual([{ idempotency_key: 'generation_refund:generation' }])
    expect(sqlite.prepare('SELECT status,error_code,refunded FROM generations').get()).toEqual({ status: 'failed', error_code: 'dead_letter', refunded: 1 })
    expect(sqlite.prepare('SELECT dedupe_key,status FROM email_outbox').all())
      .toEqual([{ dedupe_key: 'generation_failed:generation', status: 'skipped' }])
  } finally { sqlite.close() }
})
