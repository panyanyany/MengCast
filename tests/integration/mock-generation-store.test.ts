import { describe, expect, it } from 'vitest'
import { createD1MockGenerationStore } from '../../src/server/platform/database/d1-mock-generation-store'
import { createPostgresMockGenerationStore } from '../../src/server/platform/database/postgres-mock-generation-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

type Harness = Awaited<ReturnType<typeof setupInitialSubmission>>
const raw = ' { "mockOutcome":"hang", "readyAt":9000, "sourceKey":"templates/a.mp4", "nested":{"中文":[2,1]}, "kept":null }\n'
const armed = { mockOutcome: null, readyAt: 0, sourceKey: 'templates/a.mp4', nested: { 中文: [2, 1] }, kept: null }
const factory = (native: Pick<Harness, 'd1' | 'pool'>) => native.d1
  ? createD1MockGenerationStore(native.d1) : createPostgresMockGenerationStore(native.pool!)
/** 完整19表；metadata按JSON值比较，数据库序列化空白/键顺序不充当业务字段。 */
async function snapshot(h: Harness): Promise<Record<string, Record<string, unknown>[]>> {
  const all: Record<string, Record<string, unknown>[]> = { ...await recoveryStoreSnapshot(h), generation_submissions:
    await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
    generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
  return { ...all, generations: all.generations.map(row => {
    let meta = row.provider_meta
    if (typeof meta === 'string') { try { meta = JSON.parse(meta) } catch { /* 损坏原文原样保留用于零写比较。 */ } }
    return { ...row, provider_meta: meta }
  }) }
}
async function using(backend: 'd1' | 'postgres', run: (h: Harness) => Promise<void>) {
  const h = await setupInitialSubmission(backend, false)
  try {
    await h.database.execute(`UPDATE generations SET provider='mock',provider_meta=${h.d1 ? '?' : '$1'} WHERE id='generation'`, [raw])
    await run(h)
  } finally { await h.close() }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}解除mock hang的窄更新`, () => {
  for (const status of ['queued', 'processing', 'succeeded', 'failed'] as const) it(`保旧资格不新增status限制:${status}`, async () => {
    await using(backend, async h => {
      await h.database.execute(`UPDATE generations SET status=${h.d1 ? '?' : '$1'},removed_at='removed',expired_at='expired' WHERE id='generation'`, [status])
      const before = await snapshot(h)
      expect(Object.keys(before)).toHaveLength(19)
      expect(await factory(h).armOwned('owner', 'generation')).toBe(true)
      const expected = { ...before, generations: before.generations.map(row => row.id === 'generation' ? { ...row, provider_meta: armed } : row) }
      expect(await snapshot(h)).toEqual(expected)
      expect(await factory(h).armOwned('owner', 'generation')).toBe(true)
      expect(await snapshot(h)).toEqual(expected)
      for (const userId of ['owner', 'other']) expect(await h.read({ userId, orderId: 'missing', generationId: userId === 'owner' ? 'generation' : 'other-generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    })
  })
  for (const [userId, id] of [['other', 'generation'], ['owner', 'missing'], ["owner' OR 1=1 --", 'generation'], ['owner', "generation' OR 1=1 --"]]) {
    it(`错误owner/id绑定不更改任何表:${userId}/${id}`, async () => {
      await using(backend, async h => { const before = await snapshot(h)
        expect(await factory(h).armOwned(userId!, id!)).toBe(false); expect(await snapshot(h)).toEqual(before)
      })
    })
  }
  for (const patch of ["provider='fal'", 'provider_meta=NULL']) it(`错误provider或空meta不命中:${patch}`, async () => {
    await using(backend, async h => { await h.database.execute(`UPDATE generations SET ${patch} WHERE id='generation'`)
      const before = await snapshot(h); expect(await factory(h).armOwned('owner', 'generation')).toBe(false); expect(await snapshot(h)).toEqual(before)
    })
  })
  it('对象缺少两字段时补齐，其他嵌套JSON值保持', async () => {
    await using(backend, async h => {
      await h.database.execute(`UPDATE generations SET provider_meta=${h.d1 ? '?' : '$1'} WHERE id='generation'`, ['{"kept":[true,null,"中文"]}'])
      const before = await snapshot(h)
      expect(await factory(h).armOwned('owner', 'generation')).toBe(true)
      expect(await snapshot(h)).toEqual({ ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, provider_meta: { kept: [true, null, '中文'], mockOutcome: null, readyAt: 0 } } : row) })
    })
  })
  for (const value of ['[]', 'null', '7', '"scalar"']) it(`合法非object JSON保旧不新增字段:${value}`, async () => {
    await using(backend, async h => {
      await h.database.execute(`UPDATE generations SET provider_meta=${h.d1 ? '?' : '$1'} WHERE id='generation'`, [value])
      const before = await snapshot(h); expect(await factory(h).armOwned('owner', 'generation')).toBe(true); expect(await snapshot(h)).toEqual(before)
    })
  })
  for (const fault of ['json', 'check', 'query'] as const) it(`实际${fault}错误原对象/stack且全表不变`, async () => {
    await using(backend, async h => {
      if (fault === 'json') await h.database.execute("UPDATE generations SET provider_meta='{broken' WHERE id='generation'")
      const before = await snapshot(h)
      if (fault === 'query') await h.database.execute('ALTER TABLE generations RENAME TO broken_mock_generations')
      if (fault === 'check' && h.d1) await h.database.execute("CREATE TRIGGER reject_mock BEFORE UPDATE OF provider_meta ON generations BEGIN SELECT RAISE(ABORT,'mock_arm_check'); END")
      if (fault === 'check' && h.pool) {
        await h.database.execute("CREATE FUNCTION reject_mock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'mock_arm_check' USING ERRCODE='23514'; END $$")
        await h.database.execute('CREATE TRIGGER reject_mock BEFORE UPDATE OF provider_meta ON generations FOR EACH ROW EXECUTE FUNCTION reject_mock()')
      }
      const observed = observeRecoveryDriver(h); let failure: unknown
      try { await factory(observed.native).armOwned('owner', 'generation') } catch (error) { failure = error }
      finally { if (fault === 'query') await h.database.execute('ALTER TABLE broken_mock_generations RENAME TO generations') }
      expect(observed.errors).toHaveLength(1); expect(failure).toBeInstanceOf(Error); expect(failure).toBe(observed.errors[0]!.error)
      expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0]!.stack); expect(observed.errors[0]!.stack).toBeTruthy()
      expect(await snapshot(h)).toEqual(before)
    })
  })
})
