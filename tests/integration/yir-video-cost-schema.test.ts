import { describe, expect, it } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { isCheckViolation } from '../../src/server/platform/database/errors'

type Value = string | number | null
const now = '2035-06-01T00:00:00.000Z'
/** 只验证schema，不用直接INSERT冒称native prepare/link/外发资格。 */
function row(patch: Record<string, Value> = {}): Record<string, Value> {
  return { generation_id: 'generation', stage: 'video', plan_id: 'video-plan', user_id: 'owner', provider: 'yir',
    schema_version: 1, endpoint: 'https://gateway.yir.ai/v1/videos/generations',
    raw_body: ' { "fixed":"图😀", "file_id":"synthetic" }\n', auth_identity: 'fixture-version',
    idempotency_key: 'generation', continuation_body: null, scene_cost_cents: null, phase: 'prepared',
    claim_token: null, request_id: null, result_meta: null, accepted_at: null, retired_at: null, created_at: now, updated_at: now, ...patch }
}
async function using(backend: BusinessBackend, run: (h: Awaited<ReturnType<typeof createBusinessHarness>>,
  insert: (value: ReturnType<typeof row>) => Promise<unknown>) => Promise<void>) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', generationId: 'generation', orderId: 'order' })
    const insert = (value: ReturnType<typeof row>) => h.database.execute(`INSERT INTO generation_submissions
      (${Object.keys(value).join(',')}) VALUES (${Object.keys(value).map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(value))
    await run(h, insert)
  } finally { await h.close() }
}
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}video-only成本schema`, () => {
  it('四phase均逐字保存已选scene实际/冻结fallback成本，历史NULL与实际0不混淆', async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h)
      for (const phase of ['prepared', 'inflight', 'unknown', 'accepted']) for (const cost of [null, 0, 4, 2147483647]) {
        const id = `${phase}:${cost}`, value = row({ generation_id: id, plan_id: id, phase, scene_cost_cents: cost,
          claim_token: phase === 'prepared' ? null : 'token',
          ...(phase === 'accepted' ? { request_id: 'remote', result_meta: '{"stage":"video"}', accepted_at: now } : {}) })
        await insert(value)
        expect(await h.database.first(`SELECT * FROM generation_submissions WHERE plan_id=${h.d1 ? '?' : '$1'}`, [id])).toEqual(value)
      }
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
      expect(await h.database.query('SELECT * FROM generation_scene_files')).toEqual([])
    })
  })
  const invalid: Array<Record<string, Value>> = [{ stage: 'single', scene_cost_cents: 4 },
    { stage: 'scene', continuation_body: '{}', scene_cost_cents: 4 }, { scene_cost_cents: -1 }]
  for (const patch of invalid) it(`命名CHECK拒绝非video或负成本:${JSON.stringify(patch)}`, async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h), error: unknown = await insert(row(patch)).catch(failure => failure)
      expect(isCheckViolation(error, 'generation_submission_scene_cost_check')).toBe(true)
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([])
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
    })
  })
  it('类型和上界拒绝；成本列不放宽video continuation及prepared未知结果约束', async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h)
      for (const cost of [1.5, 2147483648, 'not-a-cost']) {
        const error: unknown = await insert(row({ scene_cost_cents: cost })).catch(failure => failure)
        expect(error).toBeInstanceOf(Error)
        if (!(error instanceof Error)) throw new Error('Expected native scene cost type/range failure')
        if (!h.d1) expect(['22P02', '22003']).toContain(Reflect.get(error, 'code'))
        else expect(isCheckViolation(error, 'generation_submission_scene_cost_check')).toBe(true)
      }
      const constraints: Array<[string, Record<string, Value>]> = [['continuation', { continuation_body: '{}' }], ['receipt', { result_meta: '{}' }]]
      for (const [constraint, patch] of constraints) {
        const error: unknown = await insert(row({ ...patch, scene_cost_cents: 4 })).catch(failure => failure)
        expect(isCheckViolation(error, `generation_submission_${constraint}_check`)).toBe(true)
      }
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([])
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
    })
  })
  it('真实退休清敏感请求保最小收据，成本不是继续执行或重建源的许可', async () => {
    await using(backend, async (h, insert) => {
      const value = row({ phase: 'accepted', claim_token: 'token', request_id: 'remote', accepted_at: now,
        retired_at: now, endpoint: null, raw_body: null, result_meta: null, scene_cost_cents: 4 })
      await insert(value); await h.database.execute("DELETE FROM generations WHERE id='generation'")
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([value])
    })
  })
})
