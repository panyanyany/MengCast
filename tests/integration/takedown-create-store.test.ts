import { describe, expect, it } from 'vitest'
import { createD1TakedownCreateStore, createPostgresTakedownCreateStore } from '../../src/server/platform/database/takedown-create-store'
import type { TakedownCreateCommand, TakedownCreateStore } from '../../src/server/takedown-create-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const command: TakedownCreateCommand = { signature: 'Test Reporter', id: 'tdr_new', reporterName: 'Reporter', reporterEmail: 'guest@example.com', reporterUserId: null, contentRef: 'https://example.com/content', generationId: null,
  reason: 'copyright', details: null, isDepicted: false, dueAt: '2026-10-29T00:00:00.000Z', locale: null, createdAt: '2026-10-27T00:00:00.000Z' }
/** 每场景独占真实数据库，仅存储能力，不混入通知、清理或HTTP。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  const store = h.d1 ? createD1TakedownCreateStore(h.d1) : createPostgresTakedownCreateStore(h.pool!)
  return { ...h, store, rows: () => h.database.query<Record<string,unknown>>('SELECT * FROM takedown_requests ORDER BY id') }
}
/** 在真实驱动边界捕获原错身份与stack；不使用伪造reject代替数据库约束。 */
async function originalFailure(h: Awaited<ReturnType<typeof setup>>, action: (store: TakedownCreateStore) => Promise<unknown>) {
  let original: unknown, stack: string | undefined
  const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
  const d1 = h.d1 && new Proxy(h.d1, { get(target,key) {
    if (key === 'prepare') return (sql: string) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s,k) {
        if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
        if (k === 'run' || k === 'first') return async () => { try { return await s[k]() } catch (error) { capture(error); throw error } }
        const value = Reflect.get(s,k); return typeof value === 'function' ? value.bind(s) : value
      } })
      try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
    }
    const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value
  } })
  const pg = h.pool && { async query(sql: string, parameters?: unknown[]) { try { return await h.pool!.query(sql,parameters) } catch (error) { capture(error); throw error } } }
  const store = d1 ? createD1TakedownCreateStore(d1) : createPostgresTakedownCreateStore(pg!)
  const error: unknown = await action(store).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error); expect(error).toBe(original); expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
}
for (const backend of ['d1','postgres'] as const) describe(`${backend}举报创建与分享定位`, () => {
  it('完整游客举报原行与NULL保存；status固定open，解析/提醒字段保持schema默认', async () => {
    const h = await setup(backend)
    try {
      await h.store.insert({ ...command, status: 'removed', reminderStage: 2 } as TakedownCreateCommand)
      expect(await h.rows()).toEqual([{ id: command.id, reporter_name: command.reporterName, reporter_email: command.reporterEmail, reporter_user_id: null, content_ref: command.contentRef, generation_id: null,
        reason: 'copyright', details: null, is_depicted: 0, status: 'open', due_at: command.dueAt, locale: null, created_at: command.createdAt,
        resolved_at: null, resolved_by: null, resolution_note: null, reminder_stage: 0, signature: command.signature }])
    } finally { await h.close() }
  })
  it('绑定全部可信特殊文本与true整数，不trim、不新增举报人或生成FK/存在校验', async () => {
    const h = await setup(backend)
    try {
      const input = { ...command, id: "tdr'); DROP TABLE users; --", reporterName: '  姓名\n签名  ', reporterEmail: "x'@example.com", reporterUserId: 'missing-reporter', generationId: 'missing-generation',
        contentRef: "https://example.com/?q=' OR 1=1--", details: '  =formula,"原文"\r\n  ', reason: 'other', isDepicted: true, locale: 'zh', dueAt: 'exact-due', createdAt: 'exact-created' }
      await h.store.insert(input)
      expect(await h.rows()).toEqual([{ id: input.id, reporter_name: input.reporterName, reporter_email: input.reporterEmail, reporter_user_id: input.reporterUserId, content_ref: input.contentRef, generation_id: input.generationId,
        reason: input.reason, details: input.details, is_depicted: 1, status: 'open', due_at: 'exact-due', locale: 'zh', created_at: 'exact-created', resolved_at: null, resolved_by: null, resolution_note: null, reminder_stage: 0, signature: command.signature }])
      expect(await h.database.query('SELECT id FROM users')).toEqual([])
    } finally { await h.close() }
  })
  it('原schema五种reason均可创建；未知reason真实CHECK拒绝，不写半行', async () => {
    const h = await setup(backend)
    try {
      for (const reason of ['intimate','impersonation','minor','copyright','other']) await h.store.insert({ ...command,id: reason,reason })
      const before = await h.rows(); expect(before).toHaveLength(5)
      await originalFailure(h,store => store.insert({ ...command,reason: 'unknown' })); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  it('分享ID精确绑定返回生成ID或null，普通读可见变化且不增加状态/删除/到期过滤', async () => {
    const h = await setup(backend)
    try {
      await h.seed({ userId: 'owner',orderId: 'order',generationId: 'generation' })
      await h.database.execute("UPDATE generations SET share_id='public-share',status='failed',expired_at='2026',removed_at='2026' WHERE id='generation'")
      expect(await h.store.generationIdByShareId('public-share')).toBe('generation')
      for (const share of ['missing','',"public-share' OR 1=1--"]) expect(await h.store.generationIdByShareId(share)).toBeNull()
      await h.database.execute("UPDATE generations SET share_id=NULL WHERE id='generation'")
      expect(await h.store.generationIdByShareId('public-share')).toBeNull(); expect(await h.rows()).toEqual([])
    } finally { await h.close() }
  })
  it('重复主键原对象/stack抛出，不覆盖先前举报', async () => {
    const h = await setup(backend)
    try {
      await h.store.insert(command); const before = await h.rows(); expect(before).toHaveLength(1)
      await originalFailure(h,store => store.insert({ ...command,reporterName: 'changed' })); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  it('其它UNIQUE原对象抛出，不把非主键冲突吞为重复成功', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('CREATE UNIQUE INDEX reporter_unique ON takedown_requests(reporter_email)')
      await h.store.insert(command); const before = await h.rows(); expect(before).toHaveLength(1)
      await originalFailure(h,store => store.insert({ ...command,id: 'second' })); expect(await h.rows()).toEqual(before)
    } finally { await h.close() }
  })
  it('真实命名尾CHECK失败原对象及完整回滚，连接仍可正常写入', async () => {
    const h = await setup(backend)
    try {
      if (h.d1) { await h.database.execute('CREATE TABLE takedown_guard(ok INTEGER CONSTRAINT takedown_tail_check CHECK(ok=1))'); await h.database.execute('CREATE TRIGGER reject_takedown AFTER INSERT ON takedown_requests BEGIN INSERT INTO takedown_guard(ok) VALUES(0); END') }
      else await h.database.execute("ALTER TABLE takedown_requests ADD CONSTRAINT takedown_tail_check CHECK(reporter_name<>'Reporter')")
      await originalFailure(h,store => store.insert(command)); expect(await h.rows()).toEqual([])
      if (h.d1) await h.database.execute('DROP TRIGGER reject_takedown')
      await h.store.insert({ ...command,reporterName: 'Allowed' }); expect(await h.rows()).toHaveLength(1)
    } finally { await h.close() }
  })
  for (const table of ['takedown_requests','generations'] as const) it(`${table}真实缺表错误原对象/stack，不兜底成功或null`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute(`ALTER TABLE ${table} RENAME TO unavailable_table`)
      await originalFailure(h,store => table === 'generations' ? store.generationIdByShareId('share') : store.insert(command))
      expect(await h.database.query('SELECT * FROM unavailable_table')).toEqual([])
    } finally { await h.close() }
  })
})
