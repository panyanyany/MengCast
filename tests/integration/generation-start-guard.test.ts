import { describe, expect, it } from 'vitest'
import { createBusinessHarness } from './business-harness'

// 此叶仅证明迁移约束与真实batch回滚；执行认领业务RED由后继合同负责。
describe('D1生成启动批内断言结构', () => {
  it('fresh为空，命名CHECK拒绝非法证明且保留原错误', async () => {
    const h = await createBusinessHarness('d1')
    try {
      expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
      await expect(h.database.execute('INSERT INTO generation_start_guard(ok) VALUES (0)'))
        .rejects.toThrow('generation_start_snapshot_guard')
      expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { await h.close() }
  })
  it('批中后续断言失败整退，成功批末清空', async () => {
    const h = await createBusinessHarness('d1')
    try {
      const d1 = h.d1!
      await expect(d1.batch([
        d1.prepare('INSERT INTO generation_start_guard(ok) VALUES (1)'),
        d1.prepare('INSERT INTO generation_start_guard(ok) VALUES (0)'),
      ])).rejects.toThrow('generation_start_snapshot_guard')
      expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
      await d1.batch([
        d1.prepare('INSERT INTO generation_start_guard(ok) VALUES (1)'),
        d1.prepare('DELETE FROM generation_start_guard'),
      ])
      expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([])
    } finally { await h.close() }
  })
  it('历史残留在批首明确失败，不以清空掩盖损坏', async () => {
    const h = await createBusinessHarness('d1')
    try {
      await h.database.execute('INSERT INTO generation_start_guard(ok) VALUES (1)')
      await expect(h.d1!.batch([
        h.d1!.prepare('INSERT INTO generation_start_guard(ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM generation_start_guard)'),
        h.d1!.prepare('DELETE FROM generation_start_guard'),
      ])).rejects.toThrow('generation_start_snapshot_guard')
      expect(await h.database.query('SELECT * FROM generation_start_guard')).toEqual([{ ok: 1 }])
    } finally { await h.close() }
  })
})
