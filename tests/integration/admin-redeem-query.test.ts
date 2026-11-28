import { describe, expect, it } from 'vitest'
import { createD1AdminRedeemQueryStore, createPostgresAdminRedeemQueryStore } from '../../src/server/platform/database/admin-redeem-query-store'
import { createD1AdminRedeemStore } from '../../src/server/platform/database/d1-admin-redeem-store'
import { createPostgresAdminRedeemStore } from '../../src/server/platform/database/postgres-admin-redeem-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

const page = { limit: 50, offset: 0 }, columns = ['code', 'batch_id', 'credits', 'max_uses', 'used_count', 'credit_valid_days', 'expires_at', 'note', 'disabled_at', 'created_at']
/** 读取实际原生管理存储创建的批次，不模拟查询结果或用户账务。 */
async function setup(backend: BusinessBackend, seeded = true) {
  const h = await createBusinessHarness(backend)
  const write = h.d1 ? createD1AdminRedeemStore(h.d1) : createPostgresAdminRedeemStore(h.pool!)
  if (seeded) {
    await write.createBatch({ adminUserId: 'admin', auditId: 'a1', now: '2022', batchId: 'batch1', codes: ['ABCD1234', 'ABCD5678'], credits: 10, maxUses: 3, creditValidDays: null, expiresAt: null, note: 'MiXeD Campaign' })
    await write.createBatch({ adminUserId: 'other', auditId: 'a2', now: '2020', batchId: 'batch2', codes: ['OTHER'], credits: 20, maxUses: 1, creditValidDays: 30, expiresAt: '2099', note: 'Second campaign' })
    await write.disable({ adminUserId: 'admin', auditId: 'a3', now: '2023', code: 'ABCD5678' })
  }
  const store = h.d1 ? createD1AdminRedeemQueryStore(h.d1) : createPostgresAdminRedeemQueryStore(h.pool!)
  return { ...h, store, write }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}兑换码后台原生查询`, () => {
  it('空表列表与导出均空数组', async () => {
    const h = await setup(backend, false)
    try { expect(await h.store.list(page)).toEqual([]); expect(await h.store.exportBatch()).toEqual([]) } finally { await h.close() }
  })
  it('列表原字段、created倒序同时间code升序，多批次筛选与分页绑定', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.list(page)
      expect(rows.map(row => row.code)).toEqual(['ABCD1234', 'ABCD5678', 'OTHER'])
      expect(rows[0]).toEqual({ code: 'ABCD1234', batch_id: 'batch1', credits: 10, max_uses: 3, used_count: 0, credit_valid_days: null, expires_at: null, note: 'MiXeD Campaign', disabled_at: null, created_by: 'admin', created_at: '2022' })
      expect(rows[1]).toMatchObject({ disabled_at: '2023' })
      expect((await h.store.list({ ...page, batch: 'batch2' })).map(row => row.code)).toEqual(['OTHER'])
      expect((await h.store.list({ limit: 1, offset: 1 })).map(row => row.code)).toEqual(['ABCD5678'])
      expect(await h.store.list({ limit: 1, offset: 3 })).toEqual([])
      expect(await h.store.list({ ...page, batch: "batch1' OR 1=1 --" })).toEqual([])
      expect(await h.store.list({ ...page, batch: 'absent' })).toEqual([])
    } finally { await h.close() }
  })
  it('code去空白连字符规范大写，note大小写兼容且保留通配，组合过滤注入不扩查询', async () => {
    const h = await setup(backend)
    try {
      expect((await h.store.list({ ...page, q: ' abcd-12 34 ' })).map(row => row.code)).toEqual(['ABCD1234'])
      for (const q of [' mixed CAMPAIGN ', 'MiXeD', 'mix%d', 'mix_d']) expect((await h.store.list({ ...page, q })).map(row => row.code)).toEqual(['ABCD1234', 'ABCD5678'])
      expect((await h.store.list({ ...page, q: 'campaign', batch: 'batch2' })).map(row => row.code)).toEqual(['OTHER'])
      expect(await h.store.list({ ...page, q: "' OR 1=1 --" })).toEqual([])
      expect(await h.store.list({ ...page, q: 'absent' })).toEqual([])
      expect(await h.store.list({ ...page, q: '   ', batch: '' })).toEqual(await h.store.list(page))
    } finally { await h.close() }
  })
  it('导出只固定十列原顺序和原生数字NULL，按批次绑定且不格式化code', async () => {
    const h = await setup(backend)
    try {
      const rows = await h.store.exportBatch()
      expect(rows.map(row => row.code)).toEqual(['ABCD1234', 'ABCD5678', 'OTHER'])
      for (const row of rows) expect(Object.keys(row)).toEqual(columns)
      expect(rows[2]).toEqual({ code: 'OTHER', batch_id: 'batch2', credits: 20, max_uses: 1, used_count: 0, credit_valid_days: 30, expires_at: '2099', note: 'Second campaign', disabled_at: null, created_at: '2020' })
      expect((await h.store.exportBatch('batch1')).map(row => row.code)).toEqual(['ABCD1234', 'ABCD5678'])
      expect(await h.store.exportBatch("batch1' OR 1=1 --")).toEqual([])
      expect(await h.store.exportBatch('absent')).toEqual([])
      expect(await h.store.exportBatch('')).toEqual(rows)
    } finally { await h.close() }
  })
  it('真实10001行导出限10000，排序截断仍保持批次范围', async () => {
    const h = await setup(backend, false)
    try {
      // 经真实写存储分为不超过1000码的批次，避免绕过现HTTP批量边界。
      for (let i = 0; i < 11; i++) {
        const codes = Array.from({ length: Math.min(1000, 10001 - i * 1000) }, (_, j) => `CODE${String(i * 1000 + j).padStart(5, '0')}`)
        await h.write.createBatch({ adminUserId: 'admin', auditId: `audit${i}`, now: '2022', batchId: 'large', codes, credits: 1, maxUses: 1, creditValidDays: null, expiresAt: null, note: 'large' })
      }
      expect((await h.database.query('SELECT code FROM redeem_codes'))).toHaveLength(10001)
      for (const batch of [undefined, 'large']) {
        const rows = await h.store.exportBatch(batch)
        expect(rows).toHaveLength(10000); expect(rows[0]!.code).toBe('CODE00000'); expect(rows[9999]!.code).toBe('CODE09999')
      }
    } finally { await h.close() }
  })
  for (const operation of ['list', 'export'] as const) it(`${operation}真实数据库错误原对象stack不吞为[]`, async () => {
    const h = await setup(backend)
    try {
      await h.database.execute('ALTER TABLE redeem_codes RENAME TO unavailable_table')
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
      const store = d1 ? createD1AdminRedeemQueryStore(d1) : createPostgresAdminRedeemQueryStore(pg!)
      const error: unknown = await (operation === 'list' ? store.list(page) : store.exportBatch()).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error); expect(error).toBe(original)
      expect((error as Error).stack).toBe(stack); expect(stack).toBeTruthy()
    } finally { await h.close() }
  })
})
