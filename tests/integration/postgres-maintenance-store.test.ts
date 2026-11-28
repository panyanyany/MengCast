import { expect, it } from 'vitest'
import { createPostgresMaintenanceStore } from '../../src/server/platform/database/postgres-maintenance-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

const now = '2035-06-02T00:00:00.000Z'
/** 真实准入扣费后设定历史批次有效期，不直接修改余额或补造退款流水。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres', false)
  try {
    const sessions = createPostgresSessionStore(h.pool!)
    for (const [id, expiresAt] of [['old', '2035-06-01T23:59:59.999Z'], ['boundary', now], ['live', '2036']]) {
      await sessions.create({ id: id!, userId: 'owner', expiresAt: expiresAt!, createdAt: '2035', userAgent: null, ip: null })
    }
    for (const [id, status, createdAt] of [['old', 'pending', '2035-05-31T23:59:59.999Z'], ['boundary', 'pending', '2035-06-01T00:00:00.000Z'],
      ['paid', 'paid', '2035-05-31T23:59:59.999Z'], ['refunded', 'refunded', '2035-05-31T23:59:59.999Z']]) {
      await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,status,created_at,updated_at)
        VALUES ($1,'owner','mock','starter',10,100,'USD',$2,$3,$3)`, [id, status, createdAt])
    }
    await h.database.execute("UPDATE credit_grants SET expires_at=$1 WHERE user_id='owner'", [now])
    const store = createPostgresMaintenanceStore(h.pool!)
    return { h, store, close: h.close,
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
        return { ...await recoveryStoreSnapshot(h), generation_submissions:
          await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      } }
  } catch (error) { await h.close(); throw error }
}
it('session与24h订单严格小于，积分到期含等号，原子维护且重放零写', async () => {
  const f = await fixture()
  try {
    const before = await f.snapshot(); await f.store.cleanup(now)
    const after = await f.snapshot()
    expect(after.sessions).toEqual(before.sessions.filter(row => row.id !== 'old'))
    expect(after.orders).toEqual(before.orders.map(row => row.id === 'old' ? { ...row, status: 'canceled', updated_at: now } : row))
    expect(await f.h.read({ userId: 'owner', orderId: 'old', generationId: 'generation' })).toMatchObject({ balance: 0, ledger: 0, grants: 0, order: 'canceled' })
    expect(await f.h.read({ userId: 'other', orderId: 'missing', generationId: 'other-generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
    const grant = before.credit_grants.find(row => row.user_id === 'owner')!
    expect(after.credit_ledger.filter(row => row.reason === 'expire')).toEqual([{ id: expect.any(String), user_id: 'owner', delta: -10,
      reason: 'expire', ref_id: grant.id, idempotency_key: `expire:${grant.id}:${now}`, note: 'purchase', created_at: now }])
    for (const table of Object.keys(before).filter(k => !['sessions','orders','users','credit_grants','credit_ledger'].includes(k))) expect(after[table]).toEqual(before[table])
    await f.store.cleanup(now); expect(await f.snapshot()).toEqual(after)
  } finally { await f.close() }
})
it('实际到期流水尾CHECK失败整批回滚session/order/三账，原驱动错误不吞', async () => {
  const f = await fixture()
  try {
    const before = await f.snapshot()
    await f.h.database.execute("CREATE FUNCTION reject_expiry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.reason='expire' THEN RAISE EXCEPTION 'expiry batch failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$")
    await f.h.database.execute('CREATE TRIGGER reject_expiry BEFORE INSERT ON credit_ledger FOR EACH ROW EXECUTE FUNCTION reject_expiry()')
    let failure: unknown
    try { await f.store.cleanup(now) } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: '23514', message: 'expiry batch failure' }); expect(failure).toBeInstanceOf(Error)
    expect(failure instanceof Error ? failure.stack : undefined).toBeTruthy(); expect(await f.snapshot()).toEqual(before)
  } finally { await f.close() }
})
for (const refundFirst of [true, false]) it(`真实退款${refundFirst ? '先' : '后'}到期，原批次有效期不变且下一轮作废`, async () => {
  const f = await fixture()
  try {
    const failure = createPostgresGenerationFailureStore(f.h.pool!)
    const refund = () => failure.fail({ generationId: 'generation', code: 'timeout', message: 'Generation timed out', now })
    // 两种实际提交顺序，明确不冒并发锁证据；到期后退款仍保原expires_at待下一轮作废。
    if (refundFirst) { expect(await refund()).toBe(true); await f.store.cleanup(now) }
    else { await f.store.cleanup(now); expect(await refund()).toBe(true) }
    if (!refundFirst) {
      // 原expire:<grant>:<now>键不能吞冲突；同刻晚退款需要下一轮新时间作废。
      const pending = await f.snapshot(); let collision: unknown
      try { await f.store.cleanup(now) } catch (error) { collision = error }
      expect(collision).toMatchObject({ code: '23505' }); expect(collision).toBeInstanceOf(Error)
      expect(collision instanceof Error ? collision.stack : undefined).toBeTruthy()
      expect(await f.snapshot()).toEqual(pending)
    }
    await f.store.cleanup('2035-06-02T00:00:01.000Z')
    expect(await f.h.read({ userId: 'owner', orderId: 'old', generationId: 'generation' })).toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: 'failed' })
    expect(await f.h.database.query("SELECT SUM(delta)::integer AS total FROM credit_ledger WHERE reason='expire'"))
      .toEqual([{ total: -20 }])
    expect(await f.h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'"))
      .toEqual([{ delta: 10, idempotency_key: 'generation_refund:generation' }])
    const before = await f.snapshot(); expect(await refund()).toBe(false); await f.store.cleanup(now); expect(await f.snapshot()).toEqual(before)
  } finally { await f.close() }
})
it('真实退款与两次全站维护并发后三账一致，下一轮清掉晚到的已过期退款', async () => {
  const f = await fixture()
  try {
    const failure = createPostgresGenerationFailureStore(f.h.pool!)
    const results = await Promise.all([f.store.cleanup(now), f.store.cleanup('2035-06-02T00:00:00.001Z'),
      failure.fail({ generationId: 'generation', code: 'timeout', message: 'Generation timed out', now })])
    expect(results[2]).toBe(true)
    // 此例验证真实重叠事务最终不变量，不声称指定PID阻塞或特定提交次序。
    await f.store.cleanup('2035-06-02T00:00:02.000Z')
    expect(await f.h.read({ userId: 'owner', orderId: 'old', generationId: 'generation' })).toMatchObject({ balance: 0, ledger: 0, grants: 0, generation: 'failed' })
    expect(await f.h.database.query("SELECT SUM(delta)::integer AS total FROM credit_ledger WHERE reason='expire'"))
      .toEqual([{ total: -20 }])
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE idempotency_key='generation_refund:generation'"))
      .toEqual([{ delta: 10 }])
    expect(await f.h.database.query("SELECT expires_at FROM credit_grants WHERE user_id='owner'"))
      .toEqual([{ expires_at: now }])
    expect(await f.h.read({ userId: 'other', orderId: 'missing', generationId: 'other-generation' })).toMatchObject({ balance: 10, ledger: 10, grants: 10 })
  } finally { await f.close() }
})
