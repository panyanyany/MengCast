import { expect, it } from 'vitest'
import { ledgerStatements, clawbackStatements, expireStatements, type LedgerEntry } from '../../src/server/credits'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { clawbackPostgresCredits, expirePostgresAccount } from '../../src/server/platform/database/postgres-expiry'
import { createBusinessHarness, type BusinessBackend } from './business-harness'

export const missingRefundCommand = { generationId: 'task', userId: 'owner' }
const now = '2035-01-02T00:00:00.000Z'
type Harness = Awaited<ReturnType<typeof createBusinessHarness>>
// 后继才定义产品接口；这里仅描述真实工厂必须提供的最小结构，不注册替代实现。
type Factory = (h: Harness, observe?: (error: unknown) => void) => {
  assertMissingRefund(command: typeof missingRefundCommand): Promise<void>
}
type Mode = 'allocated' | 'legacy' | 'zero' | 'unrefunded' | 'present'

/** 统一真实账务入口，准备夹具也不能直接修改余额或批次remaining。 */
async function post(h: Harness, entry: LedgerEntry) {
  if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry, now))
  else await postPostgresLedger(h.pool!, entry)
}

/** 真扣费→真退款→原生终态DELETE，用户仍active；legacy仅模拟旧无分配元数据。 */
export async function setupMissingRefundFixture(backend: BusinessBackend, mode: Mode = 'allocated') {
  const h = await createBusinessHarness(backend)
  try {
    await h.seed({ userId: 'owner', orderId: 'order', generationId: 'task' })
    await h.seed({ userId: 'other', orderId: 'other-order', generationId: 'other-task' })
    if (mode === 'zero') await h.database.execute("UPDATE generations SET credits_cost=0 WHERE id='task'")
    await post(h, { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'fixture:grant', expiresAt: '2035-01-03' })
    await post(h, { userId: 'other', delta: 7, reason: 'purchase', idempotencyKey: 'fixture:other' })
    await post(h, { userId: 'owner', delta: mode === 'zero' ? 0 : -10, reason: 'generation',
      refId: 'task', idempotencyKey: 'generation:task' })
    if (mode === 'legacy') {
      // 只模拟旧历史无分配，保留实际扣费/余额/批次；不声称执行了旧schema迁移。
      await h.database.execute("DELETE FROM credit_allocations WHERE ledger_key='generation:task'")
    }
    if (mode === 'unrefunded') {
      // 故意构造旧终态未退款历史；不改默认refunded=0，不把它称为合法退款结果。
      await h.database.execute("UPDATE generations SET status='failed' WHERE id='task'")
    } else {
      const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
      expect(await failure.fail({ generationId: 'task', code: 'content_removed', message: 'Removed', now })).toBe(true)
    }
    if (mode !== 'present') {
      const access = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
      expect(await access.findOwned('task', 'owner')).toMatchObject({ status: 'failed', refunded: mode === 'unrefunded' ? 0 : 1 })
      expect(await access.deleteOwned({ ...missingRefundCommand, now })).toBe(true)
      expect(await access.findOwned('task', 'owner')).toBeNull()
    }
    expect(await h.database.first("SELECT status FROM users WHERE id='owner'")).toEqual({ status: 'active' })
    return h
  } catch (error) {
    await h.close()
    throw error
  }
}

/** 全行业务及财务快照；只读故障用本场景改名表保存同一原始内容。 */
export async function missingRefundSnapshot(h: Harness, renamedLedger = false) {
  const result: Record<string, Record<string, unknown>[]> = {}
  for (const table of ['users', 'generations', 'uploads', 'orders', 'sessions', 'credit_ledger', 'credit_grants',
    'credit_allocations', 'subscriptions', 'deleted_accounts', 'takedown_requests', 'admin_audit', 'email_outbox', 'media_cleanup_operations', 'media_cleanup_targets', 'blocked_media']) {
    const actual = renamedLedger && table === 'credit_ledger' ? 'refund_history_unavailable' : table
    const order = table === 'media_cleanup_targets' ? 'operation_id,kind,target_id' : '1,2'
    result[table] = await h.database.query(`SELECT * FROM ${actual} ORDER BY ${order}`)
  }
  return result
}

/** 成功核验前后全行相等，余额、流水、批次仍一致；损坏夹具只要求零写，不假称账务正常。 */
async function unchanged(h: Harness, action: () => Promise<void>, healthy = false) {
  const before = await missingRefundSnapshot(h)
  await action()
  expect(await missingRefundSnapshot(h)).toEqual(before)
  if (healthy) for (const user of before.users) {
    expect(before.credit_ledger.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.delta), 0)).toBe(Number(user.credits))
    expect(before.credit_grants.filter(row => row.user_id === user.id).reduce((sum, row) => sum + Number(row.remaining), 0)).toBe(Number(user.credits))
  }
}

/** 只注册真实后继工厂的验收；本叶本身不调用此函数、不冒称adapter已通过。 */
export function registerMissingRefundContract(backend: BusinessBackend, factory: Factory) {
  for (const mode of ['allocated', 'legacy', 'zero'] as const) it(`${mode}：active用户终态删除后凭独立扣费与完整退款历史证明`, async () => {
    const h = await setupMissingRefundFixture(backend, mode)
    try {
      await unchanged(h, () => factory(h).assertMissingRefund(missingRefundCommand), true)
      await unchanged(h, () => factory(h).assertMissingRefund(missingRefundCommand), true)
    } finally { await h.close() }
  }, 30_000)

  for (const later of ['consume', 'expire', 'clawback'] as const) it(`${later}：批次余额变化不破坏原始退款历史`, async () => {
    const h = await setupMissingRefundFixture(backend)
    try {
      if (later === 'consume') await post(h, { userId: 'owner', delta: -3, reason: 'generation', refId: 'later', idempotencyKey: 'generation:later' })
      if (later === 'expire') {
        if (h.d1) await h.d1.batch(expireStatements(h.d1, '2035-01-04', 'owner'))
        else await expirePostgresAccount(h.pool!, 'owner', '2035-01-04')
      }
      if (later === 'clawback') {
        const entry = { userId: 'owner', maxAmount: 20, reason: 'account_deleted', idempotencyKey: 'fixture:clawback' } as const
        if (h.d1) await h.d1.batch(clawbackStatements(h.d1, entry))
        else await clawbackPostgresCredits(h.pool!, entry, now)
      }
      await unchanged(h, () => factory(h).assertMissingRefund(missingRefundCommand), true)
    } finally { await h.close() }
  }, 30_000)

  for (const mode of ['present', 'unrefunded'] as const) it(`${mode}不能作为缺行已退款证明`, async () => {
    const h = await setupMissingRefundFixture(backend, mode)
    try {
      await unchanged(h, async () => { await expect(factory(h).assertMissingRefund(missingRefundCommand)).rejects.toThrow() })
    } finally { await h.close() }
  }, 30_000)

  it('已有原分配时额外回退不能充当重复入账证明', async () => {
    const h = await setupMissingRefundFixture(backend)
    try {
      await post(h, { userId: 'owner', delta: 10, reason: 'generation_refund', refId: 'task', idempotencyKey: 'fixture:extra' })
      await unchanged(h, async () => { await expect(factory(h).assertMissingRefund(missingRefundCommand)).rejects.toThrow() })
    } finally { await h.close() }
  }, 30_000)

  const damages = [
    ['原扣费缺失', "DELETE FROM credit_ledger WHERE idempotency_key='generation:task'"],
    ['原扣费owner', "UPDATE credit_ledger SET user_id='other' WHERE idempotency_key='generation:task'"],
    ['原扣费ref', "UPDATE credit_ledger SET ref_id='other' WHERE idempotency_key='generation:task'"],
    ['原扣费reason', "UPDATE credit_ledger SET reason='purchase' WHERE idempotency_key='generation:task'"],
    ['原扣费key', "UPDATE credit_ledger SET idempotency_key='wrong' WHERE idempotency_key='generation:task'"],
    ['原扣费正数', "UPDATE credit_ledger SET delta=1 WHERE idempotency_key='generation:task'"],
    ['原扣费金额', "UPDATE credit_ledger SET delta=-9 WHERE idempotency_key='generation:task'"],
    ['原扣费时间', "UPDATE credit_ledger SET created_at='invalid' WHERE idempotency_key='generation:task'"],
    ['退款缺失', "DELETE FROM credit_ledger WHERE idempotency_key='generation_refund:task'"],
    ['退款owner', "UPDATE credit_ledger SET user_id='other' WHERE idempotency_key='generation_refund:task'"],
    ['退款ref', "UPDATE credit_ledger SET ref_id='other' WHERE idempotency_key='generation_refund:task'"],
    ['退款reason', "UPDATE credit_ledger SET reason='purchase' WHERE idempotency_key='generation_refund:task'"],
    ['退款金额', "UPDATE credit_ledger SET delta=9 WHERE idempotency_key='generation_refund:task'"],
    ['退款key', "UPDATE credit_ledger SET idempotency_key='wrong' WHERE idempotency_key='generation_refund:task'"],
    ['退款时间', "UPDATE credit_ledger SET created_at='invalid' WHERE idempotency_key='generation_refund:task'"],
    ['分配合计', "UPDATE credit_allocations SET amount=9 WHERE ledger_key='generation:task'"],
    ['批次归属', "UPDATE credit_allocations SET grant_id=(SELECT id FROM credit_grants WHERE user_id='other') WHERE ledger_key='generation:task'"],
    ['无原分配且无回退', "DELETE FROM credit_allocations WHERE ledger_key='generation:task'"],
  ] as const
  for (const [label, sql] of damages) it(`拒绝${label}且全行零写`, async () => {
    const h = await setupMissingRefundFixture(backend)
    try {
      await h.database.execute(sql)
      await unchanged(h, async () => { await expect(factory(h).assertMissingRefund(missingRefundCommand)).rejects.toThrow() })
    } finally { await h.close() }
  }, 30_000)

  for (const damage of ['missing', 'duplicate', 'owner', 'source', 'ref', 'amount', 'time', 'expires', 'debit'] as const) {
    it(`legacy回退${damage}损坏拒绝且零写`, async () => {
      const h = await setupMissingRefundFixture(backend, 'legacy')
      try {
        if (damage === 'duplicate') await post(h, { userId: 'owner', delta: 10, reason: 'generation_refund', refId: 'task', idempotencyKey: 'fixture:duplicate' })
        else if (damage === 'debit') await h.database.execute("DELETE FROM credit_ledger WHERE idempotency_key='generation:task'")
        else if (damage === 'missing') await h.database.execute("DELETE FROM credit_grants WHERE source='generation_refund' AND ref_id='task'")
        else {
          const updates = { owner: "user_id='other'", source: "source='purchase'", ref: "ref_id='other'",
            amount: 'amount=11', time: "created_at='2036-01-01'", expires: "expires_at='2036-01-01'" }
          await h.database.execute(`UPDATE credit_grants SET ${updates[damage]} WHERE source='generation_refund' AND ref_id='task'`)
        }
        await unchanged(h, async () => { await expect(factory(h).assertMissingRefund(missingRefundCommand)).rejects.toThrow() })
      } finally { await h.close() }
    }, 30_000)
  }

  it('错误调用owner不能借用他人历史，外来目标绑定不扩大查询', async () => {
    const h = await setupMissingRefundFixture(backend)
    try {
      for (const command of [{ generationId: 'task', userId: 'other' }, { generationId: "task' OR 1=1 --", userId: 'owner' }]) {
        await unchanged(h, async () => { await expect(factory(h).assertMissingRefund(command)).rejects.toThrow() })
      }
    } finally { await h.close() }
  }, 30_000)

  it('未知真实读取错误保原对象stack且所有行不变', async () => {
    const h = await setupMissingRefundFixture(backend)
    let original: unknown, stack: string | undefined
    try {
      await h.database.execute('ALTER TABLE credit_ledger RENAME TO refund_history_unavailable')
      const before = await missingRefundSnapshot(h, true)
      const store = factory(h, error => { original = error; stack = error instanceof Error ? error.stack : undefined })
      const error: unknown = await store.assertMissingRefund(missingRefundCommand).catch((error: unknown) => error)
      expect(original).toBeInstanceOf(Error)
      expect(error).toBe(original)
      expect(error instanceof Error ? error.message : '').toMatch(/credit_ledger/)
      expect(error instanceof Error ? error.stack : undefined).toBe(stack)
      expect(stack).toBeTruthy()
      expect(await missingRefundSnapshot(h, true)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)
}
