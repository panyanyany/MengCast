import { describe, expect, it } from 'vitest'
import { createD1ContactMessageStore, createPostgresContactMessageStore } from '../../src/server/platform/database/contact-message-store'
import type { ContactMessageInsert } from '../../src/server/contact-message-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const command: ContactMessageInsert = { id: 'msg', userId: null, email: 'guest@example.com', topic: 'general', message: 'A genuine contact message', createdAt: '2026-10-27T00:00:00.000Z' }
/** 每场景独立真实数据库；能力仅单行INSERT，不模拟通知或HTTP验证。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1ContactMessageStore(h.d1) : createPostgresContactMessageStore(h.pool!)
  return { ...h, store }
}
/** 在驱动真实run/query边界观测异常身份，而非伪造reject替代约束。 */
async function originalFailure(h: Awaited<ReturnType<typeof setup>>, input: ContactMessageInsert) {
  let original: unknown, stack: string | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
    if (key === 'prepare') return (sql: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
        if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
        if (k === 'run') return async () => { try { return await s.run() } catch (error) { capture(error); throw error } }
        const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
    try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
  } }
  const store = d1 ? createD1ContactMessageStore(d1) : createPostgresContactMessageStore(pg!)
  const error: unknown = await store.insert(input).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
  expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}联系留言存储`, () => {
  it('游客NULL身份、可信字段和创建时间完整保存，status固定open', async () => {
    const h = await setup(backend)
    try {
      const extra = { ...command, status: 'closed' }
      await h.store.insert(extra)
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([{ id: 'msg', user_id: null, email: command.email, topic: command.topic, message: command.message, status: 'open', created_at: command.createdAt }])
    } finally { await h.close() }
  })
  it('真实登录用户身份与特殊文本全绑定，不trim或改topic/消息，未知SQL片段仅作为值', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute("INSERT INTO users(id,email,created_at) VALUES ('owner','owner@example.com','2026')")
      const input = { id: "msg'); DROP TABLE users; --", userId: 'owner', email: "x'@example.com", topic: 'original-topic', message: '  =formula,\n"quoted" 中文  ', createdAt: 'exact-time' }
      await h.store.insert(input)
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([{ id: input.id, user_id: 'owner', email: input.email, topic: input.topic, message: input.message, status: 'open', created_at: 'exact-time' }])
      expect(await h.database.query('SELECT id FROM users')).toEqual([{ id: 'owner' }])
    } finally { await h.close() }
  })
  it('重复主键真实UNIQUE保原对象stack，不吞成功或覆盖原留言', async () => {
    const h = await setup(backend)
    try {
      await h.store.insert(command)
      const before = await h.database.query('SELECT * FROM contact_messages')
      await originalFailure(h, { ...command, message: 'different message' })
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual(before)
    } finally { await h.close() }
  })
  it('真实命名CHECK故障保原对象stack，拒绝后零写', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) {
        await h.database.execute('CREATE TABLE message_guard(ok INTEGER CONSTRAINT contact_message_check CHECK(ok=1))')
        await h.database.execute('CREATE TRIGGER reject_message BEFORE INSERT ON contact_messages BEGIN INSERT INTO message_guard(ok) VALUES (0); END')
      } else await h.database.execute("ALTER TABLE contact_messages ADD CONSTRAINT contact_message_check CHECK(message!='blocked')")
      await originalFailure(h, { ...command, message: 'blocked' })
      expect(await h.database.query('SELECT * FROM contact_messages')).toEqual([])
    } finally { await h.close() }
  })
  it('原schema无用户FK，可信userId即使无对应用户仍原样保存，不新增拒绝政策', async () => {
    const h = await setup(backend)
    try {
      await h.store.insert({ ...command, userId: 'missing' })
      expect(await h.database.query('SELECT user_id FROM contact_messages')).toEqual([{ user_id: 'missing' }])
    } finally { await h.close() }
  })
  it('真实缺表错误保原对象stack，不兜底为成功', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE contact_messages RENAME TO unavailable_table')
      await originalFailure(h, command)
      expect(await h.database.query('SELECT * FROM unavailable_table')).toEqual([])
    } finally { await h.close() }
  })
})
