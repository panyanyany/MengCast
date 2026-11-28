import { describe, expect, it } from 'vitest'
import type { GenerationSubmissionRow } from '../../src/server/generations/submission-store'
import { isCheckViolation } from '../../src/server/platform/database/errors'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const now = '2035-04-01T00:00:00.000Z'
const body = '{ "z":1, "unicode":"图😀", "a": [2,1], "escaped":"\\n" }\n'
/** 所有请求数据均为固定假值，不读取实际凭据或签名。 */
function row(patch: Record<string, string | number | null> = {}): Record<string, string | number | null> {
  return { generation_id: 'generation', stage: 'single', plan_id: 'plan', user_id: 'owner',
    provider: 'fal', schema_version: 1, endpoint: 'https://example.invalid/model?token=fake',
    raw_body: body, auth_identity: 'fixture-version', idempotency_key: null, continuation_body: null,
    scene_cost_cents: null, phase: 'prepared', claim_token: null, request_id: null, result_meta: null, accepted_at: null,
    retired_at: null, created_at: now, updated_at: now, ...patch }
}
/** 真实原生SQL只验证schema约束，不借直接INSERT宣称跨行业务资格成立。 */
async function using(backend: BusinessBackend, run: (h: Awaited<ReturnType<typeof createBusinessHarness>>,
  insert: (value: ReturnType<typeof row>) => Promise<unknown>) => Promise<void>) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    const insert = (value: ReturnType<typeof row>) => h.database.execute(
      `INSERT INTO generation_submissions(${Object.keys(value).join(',')}) VALUES (${Object.keys(value).map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(value))
    await run(h, insert)
  } finally { await h.close() }
}
const invalid: Array<[string, Record<string, string | number | null>]> = [
  ['stage', { stage: 'invalid' }], ['provider', { provider: 'invalid' }],
  ['version', { schema_version: 2 }], ['identity', { plan_id: '' }],
  ['identity', { generation_id: '' }], ['identity', { user_id: '' }], ['identity', { auth_identity: '' }],
  ['provider_stage', { stage: 'video', provider: 'fal' }],
  ['body', { raw_body: null }], ['body', { endpoint: null }], ['body', { endpoint: '' }],
  ['token', { phase: 'inflight' }], ['token', { phase: 'unknown' }],
  ['token', { claim_token: 'unexpected' }], ['token', { phase: 'inflight', claim_token: '' }],
  ['phase', { phase: 'retry' }], ['receipt', { phase: 'accepted', claim_token: 'token' }],
  ['receipt', { request_id: 'unexpected' }], ['receipt', { result_meta: '{}' }], ['receipt', { accepted_at: now }],
  ['receipt', { phase: 'accepted', claim_token: 'token', request_id: '', result_meta: '{}', accepted_at: now }],
  ['continuation', { continuation_body: '{}' }],
  ['continuation', { stage: 'scene', provider: 'yir', idempotency_key: 'generation:scene' }],
  ['idempotency', { idempotency_key: 'unsupported' }],
  ['idempotency', { provider: 'yir', idempotency_key: null }],
  ['idempotency', { provider: 'yir', idempotency_key: '' }],
  ['retired', { retired_at: now }],
]
for (const backend of ['d1', 'postgres'] as const) describe(`${backend}冻结提交schema`, () => {
  it('逐字TEXT保存实际请求，prepared/inflight/unknown/accepted合法且旧业务十七表零变', async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h)
      for (const phase of ['prepared', 'inflight', 'unknown', 'accepted']) {
        const value = row({ generation_id: phase, plan_id: `plan:${phase}`, phase,
          claim_token: phase === 'prepared' ? null : `token:${phase}`,
          ...(phase === 'accepted' ? { request_id: 'remote', result_meta: '{}', accepted_at: now } : {}) })
        const inserted = { ...value }
        if (phase === 'prepared') { delete inserted.phase; delete inserted.schema_version }
        await insert(inserted)
        const actual = await h.database.first<GenerationSubmissionRow>(`SELECT * FROM generation_submissions WHERE plan_id=${h.d1 ? '?' : '$1'}`, [value.plan_id])
        expect(actual).toEqual(value)
        expect(actual?.raw_body).toBe(body)
      }
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
    })
  })
  for (const [name, patch] of invalid) it(`命名CHECK拒绝${name}:${JSON.stringify(patch)}`, async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h)
      const error = await insert(row(patch)).catch(failure => failure)
      expect(isCheckViolation(error, `generation_submission_${name}_check`)).toBe(true)
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([])
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
    })
  })
  it('plan唯一、generation+stage主键和single/scene初始唯一，video可同初始共存', async () => {
    await using(backend, async (h, insert) => {
      const initial = row({ stage: 'scene', provider: 'yir', idempotency_key: 'generation:scene', continuation_body: body })
      await insert(initial)
      const baseline = await h.database.query('SELECT * FROM generation_submissions')
      const duplicates: Array<Record<string, string | number | null>> = [
        { plan_id: 'other' }, { generation_id: 'other' }, { stage: 'single', plan_id: 'initial-duplicate', continuation_body: null },
      ]
      for (const patch of duplicates) {
        const error = await insert({ ...initial, ...patch }).catch(failure => failure)
        expect(error).toBeInstanceOf(Error)
        if (!(error instanceof Error)) throw new Error('Expected native constraint failure')
        if (!h.d1) expect(Reflect.get(error, 'code')).toBe('23505')
        else expect(error.message).toContain('UNIQUE constraint failed')
        expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual(baseline)
      }
      await insert(row({ stage: 'video', provider: 'yir', plan_id: 'video-plan', idempotency_key: 'generation', continuation_body: null }))
      expect(await h.database.query('SELECT stage FROM generation_submissions ORDER BY stage')).toEqual([{ stage: 'scene' }, { stage: 'video' }])
    })
  })
  it('退休清endpoint/body/continuation/meta，保最小收据且拒绝残留敏感列', async () => {
    await using(backend, async (h, insert) => {
      const retired = row({ phase: 'accepted', claim_token: 'execution', request_id: 'remote', accepted_at: now,
        retired_at: now, endpoint: null, raw_body: null, result_meta: null })
      await insert(retired)
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([retired])
      for (const column of ['endpoint', 'raw_body', 'continuation_body', 'result_meta']) {
        const error = await insert({ ...retired, generation_id: column, plan_id: column, [column]: 'fake-sensitive' }).catch(failure => failure)
        expect(isCheckViolation(error, 'generation_submission_retired_check')).toBe(true)
      }
      // 无业务外键：删除旧generation不级联丢失远端receipt；注销退休接线另叶验证。
      await h.database.execute("DELETE FROM generations WHERE id='generation'")
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual([retired])
    })
  })
})
