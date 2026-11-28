import { describe, expect, it } from 'vitest'
import { createD1GenerationCreatePreflightStore } from '../../src/server/platform/database/d1-generation-create-preflight-store'
import { createPostgresGenerationCreatePreflightStore } from '../../src/server/platform/database/postgres-generation-create-preflight-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const day = '2035-05-01T00:00:00.000Z'
const factory = (native: Parameters<typeof observeRecoveryDriver>[0]) => native.d1
  ? createD1GenerationCreatePreflightStore(native.d1) : createPostgresGenerationCreatePreflightStore(native.pool!)
/** 可信种子刻意包含他人、非活跃状态及次日；预检不能悄改旧SQL语义。 */
async function setup(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'generation' })
    await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-generation' })
    await h.database.execute("UPDATE users SET locale='en'")
    for (const [id, user, expired, state] of [
      ['ready', 'owner', null, 'ready'], ['pending', 'owner', null, 'pending'],
      ['expired', 'owner', day, 'ready'], ['foreign', 'other', null, 'ready'],
    ] as const) {
      const values = [id, user, `uploads/${id}`, 'image/png', 7, day, expired, state]
      await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,expired_at,write_state)
        VALUES (${values.map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, values)
    }
    await h.database.execute("UPDATE generations SET created_at='2035-04-30T23:59:59.999Z'")
    for (const [id, user, status, time] of [
      ['boundary', 'owner', 'processing', day],
      ['completed', 'owner', 'succeeded', '2035-05-01T12:00:00.000Z'],
      ['failed', 'other', 'failed', day],
      ['tomorrow', 'other', 'queued', '2035-05-02T00:00:00.000Z'],
    ] as const) {
      const values = [id, user, 'style', 'duration', 5, 1, 'ready', status, 'mock', time, time]
      await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,
        upload_id,status,provider,created_at,updated_at) VALUES (${values.map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, values)
    }
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => ({ ...await recoveryStoreSnapshot(h),
      generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage') })
    return { h, store: factory(h), snapshot }
  } catch (error) { await h.close(); throw error }
}

for (const backend of ['d1', 'postgres'] as const) describe(`${backend}生成HTTP原生预检`, () => {
  it('完整本人上传及pending保留，过期/他人/缺失拒绝，全部读取零写入', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      for (const id of ['ready', 'pending']) {
        expect(await f.store.findOwnedUpload(id, 'owner'))
          .toEqual(await f.h.database.first(`SELECT * FROM uploads WHERE id=${f.h.d1 ? '?' : '$1'}`, [id]))
      }
      for (const id of ['expired', 'foreign', 'missing']) expect(await f.store.findOwnedUpload(id, 'owner')).toBeNull()
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.h.close() }
  })
  it('active限定本人queued/processing；日计数全站全状态且包含边界和次日，返回number', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      expect(await f.store.countActive('owner')).toBe(2)
      expect(await f.store.countActive('other')).toBe(2)
      expect(await f.store.countActive('missing')).toBe(0)
      expect(await f.store.countSince(day)).toBe(4)
      expect(await f.store.countSince('2035-05-01T00:00:00.001Z')).toBe(2)
      expect(await f.store.countSince('2099-01-01T00:00:00.000Z')).toBe(0)
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.h.close() }
  })
  it('locale仅改本人指定字段，missing无插入，十八表其余字段不变', async () => {
    const f = await setup(backend)
    try {
      const before = await f.snapshot()
      expect(Object.keys(before)).toHaveLength(18)
      await f.store.rememberLocale('owner', 'zh')
      await f.store.rememberLocale('missing', 'en')
      expect(await f.snapshot()).toEqual({ ...before,
        users: before.users.map(row => row.id === 'owner' ? { ...row, locale: 'zh' } : row) })
    } finally { await f.h.close() }
  })
  it('locale尾CHECK真实故障整十八表回滚，原驱动error及stack不替换', async () => {
    const f = await setup(backend)
    try {
      await f.h.database.execute('CREATE TABLE preflight_guard(ok INTEGER CONSTRAINT preflight_locale_tail_check CHECK(ok=1))')
      if (f.h.d1) await f.h.database.execute('CREATE TRIGGER preflight_guard AFTER UPDATE OF locale ON users BEGIN INSERT INTO preflight_guard VALUES(0); END')
      else {
        await f.h.database.execute('CREATE FUNCTION preflight_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO preflight_guard VALUES(0); RETURN NEW; END $$')
        await f.h.database.execute('CREATE TRIGGER preflight_guard AFTER UPDATE OF locale ON users FOR EACH ROW EXECUTE FUNCTION preflight_guard()')
      }
      const observed = observeRecoveryDriver(f.h), before = await f.snapshot()
      const error = await factory(observed.native).rememberLocale('owner', 'zh').catch(failure => failure)
      expect(error).toBeInstanceOf(Error)
      expect(observed.errors).toHaveLength(1)
      expect(error).toBe(observed.errors[0]!.error)
      if (!(error instanceof Error)) throw new Error('Expected native locale failure')
      expect(error.stack).toBe(observed.errors[0]!.stack)
      expect(error.stack).toBeTruthy()
      expect(error.message).toContain('preflight_locale_tail_check')
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.h.close() }
  })
})
