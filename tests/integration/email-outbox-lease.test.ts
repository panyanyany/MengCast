import { describe, expect, it } from 'vitest'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import type { EmailOutboxFinish } from '../../src/server/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z', lease = '2026-10-27T12:05:00.000Z'
const sent: EmailOutboxFinish = { status: 'sent', subject: 'new subject', messageId: 'provider-new' }
/** 全部状态操作走真实原生存储，代理仅观测驱动异常、SQL及连接释放。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  let original: unknown, stack: string | undefined, active = 0
  const sqls: string[] = []
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, name) {
    if (name === 'prepare') return (sql: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
        if (key === 'first' || key === 'run') return async () => {
          sqls.push(sql)
          try { return await s[key]() } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(s, key); return typeof value === 'function' ? value.bind(s) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = { async connect() {
    const client = await h.pool!.connect(); active++
    return new Proxy(client, { get(target, name) {
      if (name === 'release') return (...args: Parameters<typeof target.release>) => { active--; return target.release(...args) }
      if (name === 'query') return async (sql: string, parameters?: unknown[]) => {
        sqls.push(sql)
        try { return await target.query(sql, parameters) } catch (error) { capture(error); throw error }
      }
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  const store = d1 ? createD1EmailOutboxStore(d1) : createPostgresEmailOutboxStore(pool)
  await store.enqueue({ rows: [{ id: 'email', dedupeKey: 'event', template: 'welcome', toEmail: 'owner@example.com', userId: null, locale: 'zh', params: '{}' }], configured: true, now })
  sqls.length = 0
  return { ...h, store, sqls, observed: () => ({ original, stack, active }),
    read: () => h.database.first<Record<string, unknown>>("SELECT * FROM email_outbox WHERE id='email'"),
    claim: (claim = 'random-A', at = now) => store.claim({ id: 'email', claim, now: at }),
    finish: (claim = 'random-A', result = sent, at = now) => store.finish({ id: 'email', claim, result, now: at }) }
}
/** 错误必须来自真实驱动且保持对象/stack；不能被当作失去租约返回false。 */
async function originalError(h: Awaited<ReturnType<typeof setup>>, action: () => Promise<unknown>) {
  const error: unknown = await action().catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observed().original)
  expect((error as Error).stack).toBe(h.observed().stack); expect(h.observed().stack).toBeTruthy()
  expect(h.observed().active).toBe(0)
  expect(await h.database.first('SELECT 1 AS available')).toEqual({ available: 1 })
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}发件箱领取与条件写回`, () => {
  it('到期边界单UPDATE返回完整行，增加attempts且固定五分钟租约，可信随机身份绑定', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read(), claim = "random'); DROP TABLE email_outbox;--"
      const taken = await h.claim(claim)
      expect(taken).toEqual({ ...before, attempts: 1, next_attempt_at: lease, delivery_claim: claim })
      expect(await h.read()).toEqual(taken)
      expect(h.sqls).toHaveLength(1); expect(h.sqls[0]).toMatch(/^UPDATE email_outbox/)
      expect(h.observed().active).toBe(0)
    } finally { await h.close() }
  })
  it('missing/未来租约/终态不能领取且零变更，错误id或身份不能finish', async () => {
    const h = await setup(backend)
    try {
      const before = await h.read()
      expect(await h.store.claim({ id: 'missing', claim: 'x', now })).toBeNull()
      expect(await h.claim('early', '2026-10-27T11:59:59.999Z')).toBeNull()
      expect(await h.read()).toEqual(before)
      for (const status of ['sent', 'failed', 'skipped']) {
        await h.database.execute(`UPDATE email_outbox SET status='${status}' WHERE id='email'`)
        const terminal = await h.read()
        expect(await h.claim()).toBeNull(); expect(await h.finish()).toBe(false); expect(await h.read()).toEqual(terminal)
      }
      await h.database.execute("UPDATE email_outbox SET status='pending' WHERE id='email'")
      await h.claim()
      const taken = await h.read()
      expect(await h.finish('other')).toBe(false)
      expect(await h.store.finish({ id: 'missing', claim: 'random-A', result: sent, now })).toBe(false)
      expect(await h.read()).toEqual(taken)
    } finally { await h.close() }
  })
  it('12个真实并发领取只有一个胜出，租约未到重试不增加attempts', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => h.claim(`random-${i}`)))
      const winners = results.filter(row => row !== null)
      expect(winners).toHaveLength(1); expect(winners[0]!.attempts).toBe(1)
      expect(await h.claim('retry')).toBeNull(); expect(await h.read()).toEqual(winners[0])
    } finally { await h.close() }
  })
  it('sent条件提交清除身份、错误，设置消息号/时间；重复finish不覆盖', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE email_outbox SET last_error='old-error',subject='old subject' WHERE id='email'")
      const taken = await h.claim()
      expect(await h.finish()).toBe(true)
      const expected = { ...taken, status: 'sent', subject: sent.subject, provider_message_id: 'provider-new', last_error: null, sent_at: now, delivery_claim: null }
      expect(await h.read()).toEqual(expected)
      expect(await h.finish('random-A', { status: 'failed', subject: null, error: 'late', retryAt: null })).toBe(false)
      expect(await h.read()).toEqual(expected)
    } finally { await h.close() }
  })
  for (const status of ['pending', 'failed'] as const) it(`${status}写回保COALESCE空值语义、清claim和原尝试数`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("UPDATE email_outbox SET subject='original' WHERE id='email'")
      const taken = await h.claim()
      expect(await h.finish('random-A', { status, subject: null, error: 'provider error', retryAt: null })).toBe(true)
      expect(await h.read()).toEqual({ ...taken, status, subject: 'original', last_error: 'provider error', delivery_claim: null })
      await h.database.execute("UPDATE email_outbox SET status='pending' WHERE id='email'")
      const next = await h.claim('random-B', lease)
      expect(await h.finish('random-B', { status, subject: 'replacement', error: 'new error', retryAt: '2026-10-27T12:20:00.000Z' })).toBe(true)
      expect(await h.read()).toEqual({ ...next, status, subject: 'replacement', last_error: 'new error', next_attempt_at: '2026-10-27T12:20:00.000Z', delivery_claim: null })
    } finally { await h.close() }
  })
  for (const terminal of ['sent', 'failed'] as const) it(`旧发送过期，新领取${terminal}与旧写回真实并发，旧身份绝不覆盖`, async () => {
    const h = await setup(backend)
    try {
      await h.claim('random-A'); const newer = await h.claim('random-B', lease)
      expect(newer).toMatchObject({ attempts: 2, delivery_claim: 'random-B', next_attempt_at: '2026-10-27T12:10:00.000Z' })
      const result: EmailOutboxFinish = terminal === 'sent' ? sent : { status: 'failed', subject: 'failed subject', error: 'new failure', retryAt: null }
      expect(await Promise.all([h.finish('random-A', { status: 'pending', subject: 'STALE', error: 'stale error', retryAt: now }), h.finish('random-B', result, lease)])).toEqual([false, true])
      const final = await h.read()
      expect(final).toMatchObject({ status: terminal, attempts: 2, delivery_claim: null, subject: result.subject })
      expect(await h.finish('random-A')).toBe(false); expect(await h.read()).toEqual(final)
    } finally { await h.close() }
  })
  it('failed人工reset再领取attempts同为1的ABA，随机身份仍拒绝旧发送', async () => {
    const h = await setup(backend)
    try {
      const old = await h.claim('random-A')
      expect(await h.finish('random-A', { status: 'failed', subject: null, error: 'failure', retryAt: null })).toBe(true)
      // 明确模拟后台重置持久化结果；真实reset入口及服务接线归后续叶验证。
      await h.database.execute(`UPDATE email_outbox SET status='pending',attempts=0,last_error=NULL,next_attempt_at='${now}',delivery_claim=NULL WHERE id='email'`)
      const newer = await h.claim('random-B')
      expect(old!.attempts).toBe(1); expect(newer!.attempts).toBe(1)
      expect(await Promise.all([h.finish('random-A'), h.finish('random-B', { status: 'sent', subject: 'fresh-after-reset', messageId: 'fresh-message' })])).toEqual([false, true])
      expect(await h.read()).toEqual({ ...newer, status: 'sent', subject: 'fresh-after-reset', provider_message_id: 'fresh-message', last_error: null, sent_at: now, delivery_claim: null })
    } finally { await h.close() }
  })
  for (const phase of ['claim', 'finish'] as const) it(`${phase}真实CHECK原对象抛出，整条UPDATE原子回滚且连接释放`, async () => {
    const h = await setup(backend)
    try {
      if (phase === 'finish') await h.claim()
      const before = await h.read(), condition = phase === 'claim' ? 'NEW.attempts>0' : "NEW.status='sent'"
      if (h.d1) {
        await h.database.execute('CREATE TABLE lease_guard(ok INTEGER CONSTRAINT lease_tail_check CHECK(ok=1))')
        await h.database.execute(`CREATE TRIGGER reject_lease BEFORE UPDATE ON email_outbox WHEN ${condition} BEGIN INSERT INTO lease_guard(ok) VALUES(0); END`)
      } else await h.database.execute(`ALTER TABLE email_outbox ADD CONSTRAINT lease_tail_check CHECK(${phase === 'claim' ? 'attempts=0' : "status<>'sent'"})`)
      await originalError(h, () => phase === 'claim' ? h.claim() : h.finish())
      expect(await h.read()).toEqual(before)
    } finally { await h.close() }
  })
})
