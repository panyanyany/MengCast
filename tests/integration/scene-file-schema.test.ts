import { describe, expect, it } from 'vitest'
import type { SceneFileRow } from '../../src/server/generations/scene-file-store'
import { isCheckViolation } from '../../src/server/platform/database/errors'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const now = '2035-04-01T00:00:00.000Z', expiry = '2035-04-01T00:10:00.000Z'
const raw = '{ "files": [{"name":"scene-图.png", "size":7,"media_type":"image/png"}] }\n'
type Value = Record<string, string | number | null>
/** 固定合成metadata；直接INSERT只证明schema，不冒称scene/live跨行资格。 */
function row(patch: Value = {}): Value {
  return { generation_id: 'generation', file_plan_id: 'file-plan', user_id: 'owner', scene_plan_id: 'scene-plan',
    scene_request_id: 'scene-remote', auth_identity: 'fixture-fingerprint', files_key: 'generation:scene-file',
    file_name: 'scene-图.png', media_type: 'image/png', byte_length: 7, sha256: 'a'.repeat(64), raw_body: raw,
    phase: 'prepared', claim_token: null, file_id: null, remote_expires_at: null, ready_checked_at: null,
    video_plan_id: null, retired_at: null, created_at: now, updated_at: now, ...patch }
}
/** 两库使用既有真实migrations/harness，不改旧表或伪造业务store。 */
async function using(backend: BusinessBackend, run: (h: Awaited<ReturnType<typeof createBusinessHarness>>,
  insert: (value: Value) => Promise<unknown>) => Promise<void>) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    const insert = (value: Value) => h.database.execute(`INSERT INTO generation_scene_files(${Object.keys(value).join(',')})
      VALUES (${Object.keys(value).map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(value))
    await run(h, insert)
  } finally { await h.close() }
}
const invalid: Array<[string, Value]> = [
  ['identity', { generation_id: '' }], ['identity', { scene_plan_id: '' }], ['identity', { scene_request_id: '' }],
  ['identity', { auth_identity: '' }], ['identity', { files_key: '' }], ['phase', { phase: 'retry' }],
  ['token', { phase: 'registering' }], ['token', { phase: 'unknown', claim_token: '' }], ['token', { claim_token: 'unexpected' }],
  ['metadata', { file_name: null }], ['metadata', { media_type: null }], ['metadata', { media_type: 'video/mp4' }],
  ['metadata', { byte_length: null }], ['metadata', { byte_length: 0 }], ['metadata', { byte_length: 67108865 }],
  ['metadata', { sha256: null }], ['metadata', { sha256: 'short' }], ['metadata', { sha256: 'g'.repeat(64) }], ['metadata', { raw_body: null }],
  ['receipt', { file_id: 'unexpected' }], ['receipt', { remote_expires_at: expiry }],
  ['receipt', { phase: 'registered', claim_token: 'token' }],
  ['expiry', { phase: 'registered', claim_token: 'token', file_id: 'remote', remote_expires_at: '1790000900' }],
  ['ready', { phase: 'ready', claim_token: 'token', file_id: 'remote' }],
  ['ready', { phase: 'ready', claim_token: 'token', file_id: 'remote', remote_expires_at: expiry, ready_checked_at: 'bad' }],
  ['ready', { phase: 'ready', claim_token: 'token', file_id: 'remote', remote_expires_at: now, ready_checked_at: now }],
  ['video_link', { video_plan_id: 'video-plan' }], ['retired', { retired_at: now }],
]
for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Files责任schema`, () => {
  it('原文TEXT、六phase合法、64MiB边界且旧十八表零写', async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h), submissions = await h.database.query('SELECT * FROM generation_submissions')
      for (const phase of ['prepared', 'registering', 'unknown', 'registered', 'ready', 'invalid']) {
        const value = row({ generation_id: phase, file_plan_id: `file:${phase}`, phase,
          claim_token: phase === 'prepared' ? null : 'token', byte_length: 67108864,
          ...(['registered', 'ready', 'invalid'].includes(phase) ? { file_id: `remote:${phase}`, remote_expires_at: expiry } : {}),
          ...(phase === 'ready' ? { ready_checked_at: now, video_plan_id: 'video-plan' } : {}) })
        await insert(value)
        const actual = await h.database.first<SceneFileRow>(`SELECT * FROM generation_scene_files WHERE generation_id=${h.d1 ? '?' : '$1'}`, [phase])
        expect(actual).toEqual(value); expect(actual?.raw_body).toBe(raw)
      }
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual(submissions)
    })
  })
  for (const [name, patch] of invalid) it(`命名CHECK拒绝${name}:${JSON.stringify(patch)}`, async () => {
    await using(backend, async (h, insert) => {
      const before = await recoveryStoreSnapshot(h), submissions = await h.database.query('SELECT * FROM generation_submissions')
      const error: unknown = await insert(row(patch)).catch(failure => failure)
      expect(isCheckViolation(error, `scene_file_${name}_check`)).toBe(true)
      expect(await h.database.query('SELECT * FROM generation_scene_files')).toEqual([])
      expect(await h.database.query('SELECT * FROM generation_submissions')).toEqual(submissions)
      expect(await recoveryStoreSnapshot(h)).toEqual(before)
    })
  })
  it('generation/file_plan/video_plan分别唯一，退休清敏感metadata且删来源不丢最小file责任', async () => {
    await using(backend, async (h, insert) => {
      const ready = row({ phase: 'ready', claim_token: 'token', file_id: 'remote', remote_expires_at: expiry,
        ready_checked_at: now, video_plan_id: 'video-plan' })
      await insert(ready)
      const baseline = await h.database.query('SELECT * FROM generation_scene_files')
      const conflicts: Value[] = [{ file_plan_id: 'other' }, { generation_id: 'other' },
        { generation_id: 'other', file_plan_id: 'other' }]
      for (const patch of conflicts) {
        const error: unknown = await insert({ ...ready, ...patch }).catch(failure => failure)
        expect(error).toBeInstanceOf(Error)
        if (!(error instanceof Error)) throw new Error('Expected native unique constraint error')
        if (h.d1) expect(error.message).toContain('UNIQUE constraint failed')
        else expect(Reflect.get(error, 'code')).toBe('23505')
        expect(await h.database.query('SELECT * FROM generation_scene_files')).toEqual(baseline)
      }
      const retired = { ...ready, file_name: null, media_type: null, byte_length: null, sha256: null,
        raw_body: null, ready_checked_at: null, retired_at: now }
      await h.database.execute(`UPDATE generation_scene_files SET file_name=NULL,media_type=NULL,byte_length=NULL,
        sha256=NULL,raw_body=NULL,ready_checked_at=NULL,retired_at=${h.d1 ? '?' : '$1'}`, [now])
      await h.database.execute("DELETE FROM generations WHERE id='generation'")
      expect(await h.database.query('SELECT * FROM generation_scene_files')).toEqual([retired])
      for (const column of ['file_name', 'media_type', 'byte_length', 'sha256', 'raw_body', 'ready_checked_at']) {
        const error: unknown = await insert({ ...retired, generation_id: column, file_plan_id: column,
          video_plan_id: null, [column]: column === 'byte_length' ? 1 : 'sensitive' }).catch(failure => failure)
        expect(isCheckViolation(error, 'scene_file_retired_check')).toBe(true)
      }
    })
  })
})
