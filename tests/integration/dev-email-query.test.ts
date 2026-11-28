import { describe, expect, it } from 'vitest'
import type { DevEmailRow } from '../../src/server/dev-email-query-store'
import type { EmailOutboxEnqueueRow } from '../../src/server/email-outbox-store'
import { createD1DevEmailQueryStore, createPostgresDevEmailQueryStore } from '../../src/server/platform/database/dev-email-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const early = '2035-06-01T00:00:00.000Z', later = '2035-06-02T00:00:00.000Z'
const raw = ' { "label":"中文😀", "array":[2,1] }\n'
const seed = (id: string, dedupeKey: string, toEmail = 'Owner@Example.COM'): EmailOutboxEnqueueRow => ({
  id, dedupeKey, toEmail, template: 'welcome', userId: null, locale: 'zh', params: raw,
})
/** 独立期望来自可信入箱命令，不用实际查询行回填投影。 */
function pending(row: EmailOutboxEnqueueRow): DevEmailRow {
  return { id: row.id, dedupe_key: row.dedupeKey, template: row.template, to_email: row.toEmail,
    user_id: row.userId, locale: row.locale, params: row.params, subject: null, status: 'pending', attempts: 0,
    provider_message_id: null, last_error: null }
}
const factory = (h: Pick<Awaited<ReturnType<typeof createBusinessHarness>>, 'd1' | 'pool'>) => h.d1
  ? createD1DevEmailQueryStore(h.d1) : createPostgresDevEmailQueryStore(h.pool!)
/** 复用实际outbox入箱与投递写回，不复制邮件业务或伪造查询结果。 */
async function setup(backend: 'd1' | 'postgres') {
  const h = await createBusinessHarness(backend)
  const outbox = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
  return { ...h, outbox, async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
    return { ...await recoveryStoreSnapshot(h), generation_submissions:
      await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') }
  } }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}开发邮件精确只读投影`, () => {
  it('空集与无匹配返回空，不写真实十八表', async () => {
    const h = await setup(backend)
    try {
      const before = await h.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      expect(await factory(h).list({ to: 'missing@example.com', ref: null })).toEqual([])
      expect(await factory(h).list({ to: null, ref: 'missing' })).toEqual([])
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
  it('12字段完整且原params逐字保留，真实投递后的subject/provider/attempts不丢', async () => {
    const h = await setup(backend)
    try {
      const row = { ...seed('sent', 'generation:one'), userId: 'trusted-user', params: raw }
      expect(await h.outbox.enqueue({ rows: [row], configured: true, now: early })).toEqual(['sent'])
      expect(await h.outbox.claim({ id: 'sent', claim: 'real-claim', now: early })).not.toBeNull()
      expect(await h.outbox.finish({ id: 'sent', claim: 'real-claim', now: later,
        result: { status: 'sent', subject: '真实subject', messageId: 'native-provider' } })).toBe(true)
      const before = await h.snapshot()
      const result = await factory(h).list({ to: 'owner@example.com', ref: 'one' })
      expect(result).toEqual([{ ...pending(row), status: 'sent', attempts: 1, subject: '真实subject', provider_message_id: 'native-provider' }])
      expect(Object.keys(result[0]!)).toHaveLength(12)
      expect(result[0]!.params).toBe(raw)
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
  it('to与ref双AND，ref字面%_和特殊字符不作通配/注入且区分大小写', async () => {
    const h = await setup(backend)
    try {
      const literal = seed('literal', "generation:%_:'中文😀"), wildcard = seed('wildcard', 'generation:AB:x中文😀')
      const different = seed('different', "other:generation:%_:'中文😀", 'other@example.com')
      const upper = seed('upper', 'GENERATION:%_', 'owner@example.com')
      const quoted = seed('quoted', 'quoted-email', "'中文😀@example.com")
      await h.outbox.enqueue({ rows: [literal, wildcard, different, upper, quoted], configured: true, now: early })
      const store = factory(h), before = await h.snapshot()
      expect(await store.list({ to: 'owner@example.com', ref: "%_:'中文😀" })).toEqual([pending(literal)])
      expect(await store.list({ to: 'other@example.com', ref: "%_:'中文😀" })).toEqual([pending(different)])
      expect(await store.list({ to: null, ref: 'AB:x' })).toEqual([pending(wildcard)])
      expect(await store.list({ to: "'中文😀@example.com", ref: 'quoted-email' })).toEqual([pending(quoted)])
      expect(await store.list({ to: 'owner@example.com', ref: 'GENERATION' })).toEqual([pending(upper)])
      expect(await store.list({ to: "owner@example.com' OR 1=1 --", ref: null })).toEqual([])
      expect(await store.list({ to: null, ref: "' OR 1=1 --" })).toEqual([])
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
  it('按created_at再dedupe升序，无分页或状态过滤且坏JSON不隐藏', async () => {
    const h = await setup(backend)
    try {
      const z = seed('first-inserted', 'z'), a = { ...seed('second-inserted', 'a'), params: ' {broken' }
      const old = seed('last-inserted', 'zz-old')
      await h.outbox.enqueue({ rows: [z, a], configured: true, now: later })
      await h.outbox.enqueue({ rows: [old], configured: false, now: early })
      const before = await h.snapshot()
      expect(await factory(h).list({ to: 'owner@example.com', ref: null })).toEqual([
        { ...pending(old), status: 'skipped', last_error: 'email_not_configured' }, pending(a), pending(z),
      ])
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
  it('邮箱ASCII折叠与SQLite一致，输入不由store修剪或重写', async () => {
    const h = await setup(backend)
    try {
      const ascii = seed('ascii', 'ascii'), nonAscii = seed('nonascii', 'nonascii', 'Ä@example.com')
      await h.outbox.enqueue({ rows: [ascii, nonAscii], configured: true, now: early })
      const before = await h.snapshot(), store = factory(h)
      expect(await store.list({ to: 'owner@example.com', ref: null })).toEqual([pending(ascii)])
      expect(await store.list({ to: ' owner@example.com ', ref: null })).toEqual([])
      expect(await store.list({ to: 'ä@example.com', ref: null })).toEqual([])
      expect(await store.list({ to: 'Ä@example.com', ref: null })).toEqual([pending(nonAscii)])
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
  it('真实SELECT故障原Error/stack不转换为空页，恢复后十八表不变', async () => {
    const h = await setup(backend)
    try {
      await h.outbox.enqueue({ rows: [seed('kept', 'kept')], configured: true, now: early })
      const before = await h.snapshot()
      await h.database.execute('ALTER TABLE email_outbox RENAME TO broken_dev_email_outbox')
      const observed = observeRecoveryDriver(h)
      let failure: unknown
      try { await factory(observed.native).list({ to: 'owner@example.com', ref: null }) } catch (error) { failure = error }
      finally { await h.database.execute('ALTER TABLE broken_dev_email_outbox RENAME TO email_outbox') }
      expect(observed.errors).toHaveLength(1)
      expect(failure).toBeInstanceOf(Error); expect(failure).toBe(observed.errors[0]!.error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0]!.stack)
      expect(observed.errors[0]!.stack).toBeTruthy()
      expect(await h.snapshot()).toEqual(before)
    } finally { await h.close() }
  })
})
