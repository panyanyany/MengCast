import { describe, expect, it } from 'vitest'
import type { EmailOutboxEnqueueRow } from '../../src/server/email-outbox-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const now = '2026-10-27T12:00:00.000Z'
const row = (id: string, dedupeKey = id): EmailOutboxEnqueueRow => ({ id, dedupeKey, template: 'welcome', toEmail: `${id}@example.com`, userId: null, locale: 'en', params: '{}' })
/** 真实批处理/专用事务，观测原驱动异常和PG释放，不伪造查询结果。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  let original: unknown, stack: string | undefined, active = 0, batches = 0
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, name) {
    if (name === 'batch') return async (statements: D1PreparedStatement[]) => {
      batches++
      try { return await target.batch(statements) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pool = { async connect() {
    const client = await h.pool!.connect(); active++
    return new Proxy(client, { get(target, name) {
      if (name === 'release') return (...args: Parameters<typeof target.release>) => { active--; return target.release(...args) }
      if (name === 'query') return async (sql: string, parameters?: unknown[]) => {
        try { return await target.query(sql, parameters) } catch (error) { capture(error); throw error }
      }
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value
    } })
  } }
  const store = d1 ? createD1EmailOutboxStore(d1) : createPostgresEmailOutboxStore(pool)
  return { ...h, store, observed: () => ({ original, stack, active, batches }),
    enqueue: (rows: EmailOutboxEnqueueRow[], configured = true) => store.enqueue({ rows, configured, now }) }
}
/** 未知真实约束错误身份和堆栈不得被包装或转成去重成功。 */
async function failsOriginal(h: Awaited<ReturnType<typeof setup>>, rows: EmailOutboxEnqueueRow[]) {
  const error: unknown = await h.enqueue(rows).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(h.observed().original)
  expect((error as Error).stack).toBe(h.observed().stack); expect(h.observed().stack).toBeTruthy()
  expect(h.observed().active).toBe(0)
  expect(await h.database.first('SELECT 1 AS available')).toEqual({ available: 1 })
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}原生发件箱批量入队`, () => {
  it('可信字段原值绑定、固定pending与NULL/默认字段，返回真正新增ID', async () => {
    const h = await setup(backend)
    try {
      const input = { ...row("eml_'"), dedupeKey: "event'); DROP TABLE email_outbox;--", template: 'custom-trusted', toEmail: ' 中文@example.com ', userId: 'trusted-user', locale: 'zh', params: '{"raw":"中文"}' }
      expect(await h.enqueue([input, row('second')])).toEqual([input.id, 'second'])
      expect(await h.database.first('SELECT * FROM email_outbox WHERE id='+ (h.d1 ? '?' : '$1'), [input.id])).toEqual({ id: input.id, dedupe_key: input.dedupeKey, template: input.template, to_email: input.toEmail, user_id: input.userId, locale: 'zh', params: input.params, subject: null, status: 'pending', attempts: 0, next_attempt_at: now, provider_message_id: null, last_error: null, created_at: now, sent_at: null, delivery_claim: null })
      expect(h.observed().active).toBe(0); if (h.d1) expect(h.observed().batches).toBe(1)
    } finally { await h.close() }
  })
  it('未配置仍真实写skipped/email_not_configured，不返回待发送ID', async () => {
    const h = await setup(backend)
    try {
      expect(await h.enqueue([row('skip1'), row('skip2')], false)).toEqual([])
      expect(await h.database.query('SELECT id,status,last_error,attempts FROM email_outbox ORDER BY id')).toEqual(['skip1', 'skip2'].map(id => ({ id, status: 'skipped', last_error: 'email_not_configured', attempts: 0 })))
      expect(await h.enqueue([row('configured-later', 'skip1')])).toEqual([])
      expect(await h.database.query('SELECT id,status FROM email_outbox ORDER BY id')).toEqual(['skip1', 'skip2'].map(id => ({ id, status: 'skipped' })))
    } finally { await h.close() }
  })
  it('同批重复和已有key精准去重，不覆盖原内容，只返回新增顺序', async () => {
    const h = await setup(backend)
    try {
      expect(await h.enqueue([row('old', 'same')])).toEqual(['old'])
      expect(await h.enqueue([row('ignored', 'same'), row('first', 'new'), row('duplicate', 'new'), row('last')])).toEqual(['first', 'last'])
      expect(await h.database.query('SELECT id,dedupe_key FROM email_outbox ORDER BY id')).toEqual([{ id: 'first', dedupe_key: 'new' }, { id: 'last', dedupe_key: 'last' }, { id: 'old', dedupe_key: 'same' }])
    } finally { await h.close() }
  })
  it('12个真实并发批次共享key只新增一行，各自独立key不丢', async () => {
    const h = await setup(backend)
    try {
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => h.enqueue([row(`shared-${i}`, 'shared'), row(`unique-${i}`)])))
      const ids = results.flat()
      expect(ids).toHaveLength(13); expect(new Set(ids).size).toBe(13)
      const rows = await h.database.query<{ id: string; dedupe_key: string }>('SELECT id,dedupe_key FROM email_outbox')
      expect(rows).toHaveLength(13); expect(rows.filter(r => r.dedupe_key === 'shared')).toHaveLength(1)
      expect(rows.map(r => r.id).sort()).toEqual(ids.sort()); expect(h.observed().active).toBe(0)
    } finally { await h.close() }
  })
  it('空批返回空且无写入，不领取专用连接或调用D1空batch', async () => {
    const h = await setup(backend)
    try {
      expect(await h.enqueue([])).toEqual([]); expect(await h.database.query('SELECT * FROM email_outbox')).toEqual([])
      expect(h.observed()).toMatchObject({ active: 0, batches: 0 })
    } finally { await h.close() }
  })
  it('尾行真实命名CHECK错误保原对象，首行及整批全部回滚', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE email_guard(ok INTEGER CONSTRAINT email_tail_check CHECK(ok=1))')
        await h.database.execute("CREATE TRIGGER email_tail BEFORE INSERT ON email_outbox WHEN NEW.id='tail' BEGIN INSERT INTO email_guard(ok) VALUES(0); END")
      } else await h.database.execute("ALTER TABLE email_outbox ADD CONSTRAINT email_tail_check CHECK(id<>'tail')")
      await failsOriginal(h, [row('first'), row('tail')])
      expect(await h.database.query('SELECT * FROM email_outbox')).toEqual([])
      expect(await h.enqueue([row('after')])).toEqual(['after'])
    } finally { await h.close() }
  })
  it('非dedupe的尾行主键冲突不能当重复吞掉，既有行保留首行回滚', async () => {
    const h = await setup(backend)
    try {
      await h.enqueue([row('existing')])
      await failsOriginal(h, [row('first'), row('existing', 'other-key')])
      expect(await h.database.query('SELECT id,dedupe_key FROM email_outbox')).toEqual([{ id: 'existing', dedupe_key: 'existing' }])
    } finally { await h.close() }
  })
  it('其它真实UNIQUE冲突不转去重，整批回滚且连接释放', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('CREATE UNIQUE INDEX email_recipient_unique ON email_outbox(to_email)')
      await failsOriginal(h, [row('first'), { ...row('tail'), toEmail: row('first').toEmail }])
      expect(await h.database.query('SELECT * FROM email_outbox')).toEqual([])
    } finally { await h.close() }
  })
})
