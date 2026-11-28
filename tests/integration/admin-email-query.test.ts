import { describe, expect, it } from 'vitest'
import { createD1AdminEmailQueryStore, createPostgresAdminEmailQueryStore } from '../../src/server/platform/database/admin-email-query-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }
/** 发件箱读取夹具按原表持久化，不调用发送或改动账务。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const p = (i: number) => h.d1 ? '?' : `$${i}`
  if (seeded) for (const [id, key, email, status, created] of [
    ['e1', 'Generation_Succeeded:AbC', 'Alice@Example.com', 'sent', '2021'],
    ['e2', 'failed:job-two', 'BOB@example.com', 'failed', '2023'],
    ['e3', 'pending:job-three', 'alice@other.com', 'pending', '2022'],
    ['e4', 'skipped:job-four', 'charlie@example.com', 'skipped', '2020'],
  ]) await h.database.execute(`INSERT INTO email_outbox(id,dedupe_key,template,to_email,user_id,locale,params,subject,status,attempts,next_attempt_at,provider_message_id,last_error,created_at,sent_at)
    VALUES (${Array.from({ length: 15 }, (_, i) => p(i + 1)).join(',')})`,
  [id, key, 'generation_succeeded', email, `user:${id}`, 'zh', '{"private":"provider-secret-body"}', id === 'e1' ? 'subject' : null, status, 2, '2099', id === 'e1' ? 'provider-id' : null, status === 'failed' ? 'delivery error' : null, created, status === 'sent' ? '2024' : null])
  const store = h.d1 ? createD1AdminEmailQueryStore(h.d1) : createPostgresAdminEmailQueryStore(h.pool!)
  return { ...h, store }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}后台邮件原生摘要`, () => {
  it('空表返回空数组', async () => {
    const h = await setup(backend, false)
    try { expect(await h.store.list(page)).toEqual([]) } finally { await h.close() }
  })
  it('全部状态按created倒序及固定摘要列，无params正文或user_id', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.list(page)
      expect(rows.map(row => row.id)).toEqual(['e2', 'e3', 'e1', 'e4'])
      expect(rows[2]).toEqual({ id: 'e1', dedupe_key: 'Generation_Succeeded:AbC', template: 'generation_succeeded', to_email: 'Alice@Example.com', locale: 'zh', subject: 'subject', status: 'sent', attempts: 2, next_attempt_at: '2099', provider_message_id: 'provider-id', last_error: null, created_at: '2021', sent_at: '2024' })
      expect(rows[0]).toMatchObject({ subject: null, provider_message_id: null, last_error: 'delivery error', sent_at: null })
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(['id', 'dedupe_key', 'template', 'to_email', 'locale', 'subject', 'status', 'attempts', 'next_attempt_at', 'provider_message_id', 'last_error', 'created_at', 'sent_at'].sort())
      expect(JSON.stringify(rows)).not.toContain('provider-secret-body')
      expect(await h.store.list({ ...page, status: '', q: '  ' })).toEqual(rows)
    } finally { await h.close() }
  })
  it('多状态过滤与分页，未知status和注入字符串不扩查询', async () => {
    const h = await setup(backend)
    try {
      for (const [status, id] of [['sent', 'e1'], ['failed', 'e2'], ['pending', 'e3'], ['skipped', 'e4']]) expect((await h.store.list({ ...page, status })).map(row => row.id)).toEqual([id])
      expect((await h.store.list({ limit: 2, offset: 1 })).map(row => row.id)).toEqual(['e3', 'e1'])
      expect(await h.store.list({ limit: 1, offset: 4 })).toEqual([])
      for (const status of ['unknown', "sent' OR 1=1 --"]) expect(await h.store.list({ ...page, status })).toEqual([])
      expect(await h.store.list({ ...page, q: "' OR 1=1 --" })).toEqual([])
    } finally { await h.close() }
  })
  it('trim后邮箱和大小写dedupe_key匹配，组合status并保留百分号下划线通配', async () => {
    const h = await setup(backend)
    try {
      for (const q of ['  ALICE@EXAMPLE.COM  ', '  generation_SUCCEEDED:abc  ', 'GENERATION_SUCCEEDED:ABC']) expect((await h.store.list({ ...page, q })).map(row => row.id)).toEqual(['e1'])
      expect((await h.store.list({ ...page, q: 'alice' })).map(row => row.id)).toEqual(['e3', 'e1'])
      expect((await h.store.list({ ...page, q: 'alice', status: 'sent' })).map(row => row.id)).toEqual(['e1'])
      expect(await h.store.list({ ...page, q: 'alice', status: 'failed' })).toEqual([])
      expect((await h.store.list({ ...page, q: 'job-t%' })).map(row => row.id)).toEqual(['e2', 'e3'])
      expect((await h.store.list({ ...page, q: 'job-t_o' })).map(row => row.id)).toEqual(['e2'])
      expect(await h.store.list({ ...page, q: 'absent' })).toEqual([])
    } finally { await h.close() }
  })
  it('真实未知查询错误原driver对象与stack保留，不兜底空数组', async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE email_outbox RENAME TO unavailable_table')
      let original: unknown, stack: string | undefined
      const capture = (error: unknown) => { original = error; stack = error instanceof Error ? error.stack : undefined }
      const d1 = h.d1 && new Proxy(h.d1, { get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, { get(s, k) {
            if (k === 'bind') return (...values: unknown[]) => wrap(s.bind(...values))
            if (k === 'all') return async () => { try { return await s.all() } catch (error) { capture(error); throw error } }
            const value = Reflect.get(s, k); return typeof value === 'function' ? value.bind(s) : value
          } })
          try { return wrap(target.prepare(sql)) } catch (error) { capture(error); throw error }
        }
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
      } })
      const pg = h.pool && { async query(sql: string, parameters?: unknown[]) {
        try { return await h.pool!.query(sql, parameters) } catch (error) { capture(error); throw error }
      } }
      const store = d1 ? createD1AdminEmailQueryStore(d1) : createPostgresAdminEmailQueryStore(pg!)
      const error: unknown = await store.list(page).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
