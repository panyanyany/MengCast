import { expect, it } from 'vitest'
import type { CleanupRefundIdentityStore } from '../../src/server/cleanup-refund'
import type { GenerationFailureStore, GenerationRefundHistoryStore } from '../../src/server/generations/failure-store'
import type { MediaCleanupTargetRow } from '../../src/server/media-cleanup-store'
import { ledgerStatements, clawbackStatements, expireStatements, type LedgerEntry } from '../../src/server/credits'
import { createD1CleanupRefundIdentityStore, createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1GenerationAccessStore, createPostgresGenerationAccessStore } from '../../src/server/platform/database/generation-access-store'
import { createD1AccountDeletionStore } from '../../src/server/platform/database/d1-account-deletion-store'
import { createPostgresAccountDeletionStore } from '../../src/server/platform/database/postgres-account-deletion-store'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { clawbackPostgresCredits, expirePostgresAccount } from '../../src/server/platform/database/postgres-expiry'
import type { BusinessBackend } from './business-harness'
import { setupFinishFixture } from './media-cleanup-finish-fixture'
import { setupMissingRefundFixture, missingRefundSnapshot } from './missing-generation-refund-contract'

type Harness = Awaited<ReturnType<typeof setupMissingRefundFixture>>
type Dependencies = { identity: CleanupRefundIdentityStore; failure: GenerationFailureStore; history: GenerationRefundHistoryStore }
type Factory = (dependencies: Dependencies) => (target: MediaCleanupTargetRow, now: string) => Promise<'refunded' | 'account_deleted'>
type Hooks = { read?: (count: number) => Promise<void>; fail?: () => Promise<void>; history?: () => Promise<void> }
const now = '2035-01-03T00:00:00.000Z'

/** 主路径取真实持久capture目标；缺行模式仅为明确历史快照输入，不冒称实际capture。 */
export async function setupCleanupRefundFixture(backend: BusinessBackend, mode: 'captured' | 'allocated' | 'legacy' | 'zero' | 'unrefunded' = 'captured') {
  if (mode === 'captured') {
    const h = await setupFinishFixture(backend, 'remove', false)
    const target = await h.database.first<MediaCleanupTargetRow>("SELECT * FROM media_cleanup_targets WHERE kind='generation' AND target_id='source'")
    if (!target) {
      await h.close()
      throw new Error('Cleanup refund fixture target is missing')
    }
    return { h, target }
  }
  const h = await setupMissingRefundFixture(backend, mode)
  const target: MediaCleanupTargetRow = { operation_id: 'historical-plan', kind: 'generation', target_id: 'task', user_id: 'owner',
    r2_key: null, poster_key: null, refund_required: 1, notify_owner: 1, captured_live: 1 }
  return { h, target }
}

/** 包装真实能力以观察次数及调用后的真实SQL交错，不替换数据库结果或fail布尔。 */
function dependencies(h: Harness, hooks: Hooks = {}) {
  const identity = h.d1 ? createD1CleanupRefundIdentityStore(h.d1) : createPostgresCleanupRefundIdentityStore(h.pool!)
  const failure = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  const calls = { read: 0, fail: 0, history: 0 }
  let original: unknown, stack: string | undefined
  /** 原生能力抛错只记录身份，保留同一异常及堆栈。 */
  async function observe<T>(work: () => Promise<T>) {
    try { return await work() } catch (error) {
      original = error
      stack = error instanceof Error ? error.stack : undefined
      throw error
    }
  }
  const deps: Dependencies = {
    identity: { async readIdentity(id, userId) {
      calls.read++
      const result = await observe(() => identity.readIdentity(id, userId))
      await hooks.read?.(calls.read)
      return result
    } },
    failure: { async fail(command) {
      calls.fail++
      const result = await observe(() => failure.fail(command))
      await hooks.fail?.()
      return result
    } },
    history: { async assertMissingRefund(command) {
      calls.history++
      await observe(() => failure.assertMissingRefund(command))
      await hooks.history?.()
    } },
  }
  return { deps, calls, original: () => original, stack: () => stack }
}

/** 真原生退款供交错准备；不计入被测服务调用，不改refunded或余额。 */
export async function refundCleanupFixture(h: Harness, target: MediaCleanupTargetRow) {
  const store = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
  return store.fail({ generationId: target.target_id, code: 'content_removed', message: 'Removed', now })
}

/** 先核真实终态再使用用户原生DELETE，不用queued物理删除冒称合法用户行为。 */
export async function deleteCleanupFixture(h: Harness, target: MediaCleanupTargetRow) {
  const store = h.d1 ? createD1GenerationAccessStore(h.d1) : createPostgresGenerationAccessStore(h.pool!)
  expect(await store.findOwned(target.target_id, target.user_id)).toMatchObject({ status: 'failed', refunded: 1 })
  expect(await store.deleteOwned({ generationId: target.target_id, userId: target.user_id, now })).toBe(true)
}

/** 注销沿真实身份预检及原子commit，包含回收、会话撤销与匿名化。 */
export async function deleteCleanupAccount(h: Harness) {
  const store = h.d1 ? createD1AccountDeletionStore(h.d1) : createPostgresAccountDeletionStore(h.pool!)
  const expected = await store.preflight('owner')
  await store.commit({ expected, emailHash: 'fixture-cleanup-owner', now })
}

/** 健康场景三账始终一致；非目标生成/其他账户以及清理计划、通知、对象key全部不变。 */
function assertIsolation(before: Awaited<ReturnType<typeof missingRefundSnapshot>>, after: typeof before, target: MediaCleanupTargetRow) {
  for (const table of Object.keys(before)) {
    if (table === 'generations') expect(after[table].filter(r => r.id !== target.target_id)).toEqual(before[table].filter(r => r.id !== target.target_id))
    else if (['users', 'credit_ledger', 'credit_grants', 'credit_allocations'].includes(table)) {
      const unrelated = (row: Record<string, unknown>) => table === 'users' ? row.id !== target.user_id
        : table === 'credit_allocations' ? row.ledger_key !== `generation:${target.target_id}` : row.user_id !== target.user_id
      expect(after[table].filter(unrelated)).toEqual(before[table].filter(unrelated))
    } else expect(after[table]).toEqual(before[table])
  }
  for (const user of after.users) {
    expect(after.credit_ledger.filter(r => r.user_id === user.id).reduce((sum, r) => sum + Number(r.delta), 0)).toBe(user.credits)
    expect(after.credit_grants.filter(r => r.user_id === user.id).reduce((sum, r) => sum + Number(r.remaining), 0)).toBe(user.credits)
  }
}

/** 仅供后继真实服务注册，本叶不调用此注册、不制造假服务red/green。 */
export function registerCleanupRefundServiceContract(backend: BusinessBackend, factory: Factory) {
  for (const state of ['queued', 'processing', 'empty_removed', 'banned'] as const) it(`${state}：真实捕获后只调用一次原生fail，重复false也完整核验`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend)
    try {
      if (state === 'processing') await h.database.execute("UPDATE generations SET status='processing' WHERE id='source'")
      if (state === 'empty_removed') await h.database.execute("UPDATE generations SET removed_at='' WHERE id='source'")
      if (state === 'banned') await h.database.execute("UPDATE users SET status='banned' WHERE id='owner'")
      const before = await missingRefundSnapshot(h), observed = dependencies(h), verify = factory(observed.deps)
      expect(await verify(target, now)).toBe('refunded')
      expect(observed.calls).toEqual({ read: 2, fail: 1, history: 0 })
      expect(await h.database.first("SELECT status,refunded FROM generations WHERE id='source'")).toEqual({ status: 'failed', refunded: 1 })
      const after = await missingRefundSnapshot(h)
      assertIsolation(before, after, target)
      expect(await verify(target, now)).toBe('refunded')
      expect(observed.calls).toEqual({ read: 4, fail: 2, history: 0 })
      expect(await missingRefundSnapshot(h)).toEqual(after)
    } finally { await h.close() }
  }, 30_000)

  for (const mode of ['allocated', 'legacy', 'zero'] as const) it(`${mode}：初读缺行凭真实原扣费/完整history恢复，不重发退款`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, mode)
    try {
      const before = await missingRefundSnapshot(h), observed = dependencies(h)
      expect(await factory(observed.deps)(target, now)).toBe('refunded')
      expect(observed.calls).toEqual({ read: 2, fail: 0, history: 1 })
      expect(await missingRefundSnapshot(h)).toEqual(before)
      assertIsolation(before, before, target)
    } finally { await h.close() }
  }, 30_000)

  for (const later of ['consume', 'expire', 'clawback'] as const) it(`${later}：退款后批次变化不影响缺行历史证明`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, 'allocated')
    try {
      if (later === 'consume') {
        const entry = { userId: 'owner', delta: -3, reason: 'generation', refId: 'later', idempotencyKey: 'generation:later' } satisfies LedgerEntry
        if (h.d1) await h.d1.batch(ledgerStatements(h.d1, entry, '2035-01-02T00:00:00.000Z'))
        else await postPostgresLedger(h.pool!, entry)
      } else if (later === 'expire') {
        if (h.d1) await h.d1.batch(expireStatements(h.d1, '2035-01-04', 'owner'))
        else await expirePostgresAccount(h.pool!, 'owner', '2035-01-04')
      } else {
        const entry = { userId: 'owner', maxAmount: 20, reason: 'account_deleted', idempotencyKey: 'fixture:cleanup:clawback' } satisfies Parameters<typeof clawbackStatements>[1]
        if (h.d1) await h.d1.batch(clawbackStatements(h.d1, entry))
        else await clawbackPostgresCredits(h.pool!, entry, now)
      }
      const before = await missingRefundSnapshot(h)
      expect(await factory(dependencies(h).deps)(target, now)).toBe('refunded')
      expect(await missingRefundSnapshot(h)).toEqual(before)
      assertIsolation(before, before, target)
    } finally { await h.close() }
  }, 30_000)

  const invalid = [
    ['upload', null], ['no_refund', null], ['missing_user', null], ['wrong_id', null], ['wrong_owner', null],
    ['not_removed', "UPDATE generations SET removed_at=NULL WHERE id='source'"],
    ['succeeded', "UPDATE generations SET status='succeeded' WHERE id='source'"],
    ['failed0', "UPDATE generations SET status='failed' WHERE id='source'"],
    ['queued1', "UPDATE generations SET refunded=1 WHERE id='source'"],
    ['deleted_with_generation', "UPDATE users SET status='deleted' WHERE id='owner'"],
    ['generation_owner', "UPDATE generations SET user_id='other' WHERE id='source'"],
  ] as const
  // 以下只构造可达坏状态边界，不把篡改的flag/owner或history称为健康退款。
  for (const [label, sql] of invalid) it(`${label}：边界身份先拒绝，不写账务或通知`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend)
    try {
      if (sql) await h.database.execute(sql)
      const input = { ...target }
      if (label === 'upload') input.kind = 'upload'
      if (label === 'no_refund') input.refund_required = 0
      if (label === 'missing_user') input.user_id = 'missing'
      if (label === 'wrong_id') input.target_id = 'missing'
      if (label === 'wrong_owner') input.user_id = 'other'
      const before = await missingRefundSnapshot(h), observed = dependencies(h)
      await expect(factory(observed.deps)(input, now)).rejects.toThrow()
      expect(observed.calls.fail).toBe(0)
      expect(await missingRefundSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)

  for (const moment of ['before', 'after_first_read', 'after_fail', 'after_history'] as const) it(`${moment}：合法原子注销是独立account_deleted结果`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, moment === 'after_history' ? 'allocated' : 'captured')
    try {
      if (moment === 'before') await deleteCleanupAccount(h)
      const observed = dependencies(h, {
        read: async count => { if (moment === 'after_first_read' && count === 1) await deleteCleanupAccount(h) },
        fail: async () => { if (moment === 'after_fail') await deleteCleanupAccount(h) },
        history: async () => { if (moment === 'after_history') await deleteCleanupAccount(h) },
      })
      expect(await factory(observed.deps)(target, now)).toBe('account_deleted')
      expect(observed.calls.fail).toBe(moment === 'after_first_read' || moment === 'after_fail' ? 1 : 0)
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'deleted', credits: 0 })
      expect(await h.database.query("SELECT * FROM generations WHERE user_id='owner'")).toEqual([])
      const after = await missingRefundSnapshot(h)
      expect(await factory(dependencies(h).deps)(target, now)).toBe('account_deleted')
      expect(await missingRefundSnapshot(h)).toEqual(after)
    } finally { await h.close() }
  }, 30_000)

  for (const moment of ['first_read', 'fail'] as const) it(`${moment}后合法终态DELETE，false不能代替缺行history`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend)
    try {
      const observed = dependencies(h, {
        read: async count => {
          if (moment === 'first_read' && count === 1) {
            await refundCleanupFixture(h, target)
            await deleteCleanupFixture(h, target)
          }
        },
        fail: async () => { if (moment === 'fail') await deleteCleanupFixture(h, target) },
      })
      expect(await factory(observed.deps)(target, now)).toBe('refunded')
      expect(observed.calls).toEqual({ read: 3, fail: 1, history: 1 })
      const before = await missingRefundSnapshot(h)
      expect(await factory(dependencies(h).deps)(target, now)).toBe('refunded')
      expect(await missingRefundSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)

  for (const update of ["user_id='other'", 'removed_at=NULL', "status='succeeded'", 'refunded=0']) it(`退款后读资格${update}被损坏仍拒绝`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend)
    let afterHook: Awaited<ReturnType<typeof missingRefundSnapshot>> | undefined
    try {
      const observed = dependencies(h, { fail: async () => {
        // 退款已经真实提交，再构造异常身份；拒绝不代表先前退款被回滚。
        await h.database.execute(`UPDATE generations SET ${update} WHERE id='source'`)
        afterHook = await missingRefundSnapshot(h)
      } })
      await expect(factory(observed.deps)(target, now)).rejects.toThrow()
      expect(observed.calls.fail).toBe(1)
      expect(await missingRefundSnapshot(h)).toEqual(afterHook)
    } finally { await h.close() }
  }, 30_000)

  for (const damage of ['present_history', 'missing_refund', 'missing_debit', 'unrefunded'] as const) it(`${damage}：坏history不能借false或缺行声称完成`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, damage === 'present_history' ? 'captured' : damage === 'unrefunded' ? 'unrefunded' : 'allocated')
    try {
      if (damage === 'present_history') {
        await refundCleanupFixture(h, target)
        await h.database.execute("UPDATE credit_ledger SET delta=9 WHERE idempotency_key='generation_refund:source'")
      } else if (damage !== 'unrefunded') {
        await h.database.execute(`DELETE FROM credit_ledger WHERE idempotency_key='${damage === 'missing_refund' ? 'generation_refund:task' : 'generation:task'}'`)
      }
      const before = await missingRefundSnapshot(h)
      await expect(factory(dependencies(h).deps)(target, now)).rejects.toThrow()
      expect(await missingRefundSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)

  it('退款已提交后中断，重试真实fail false仍验证完整proof且不重复入账', async () => {
    const { h, target } = await setupCleanupRefundFixture(backend), interrupted = new Error('fixture interruption after refund')
    try {
      const observed = dependencies(h, { fail: async () => { throw interrupted } })
      await expect(factory(observed.deps)(target, now)).rejects.toBe(interrupted)
      expect(observed.calls.fail).toBe(1)
      const before = await missingRefundSnapshot(h)
      const retry = dependencies(h)
      expect(await factory(retry.deps)(target, now)).toBe('refunded')
      expect(retry.calls).toEqual({ read: 2, fail: 1, history: 0 })
      expect(await missingRefundSnapshot(h)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)

  for (const owner of ['owner', 'other']) it(`${owner}：缺行history之后真实重建任务是一致性错误，不把旧证明授权给新行`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, 'allocated')
    let inserted: Awaited<ReturnType<typeof missingRefundSnapshot>> | undefined
    try {
      const observed = dependencies(h, { history: async () => {
        // 明确异常历史重建边界，不声称合法writer会复用任务ID。
        await h.database.execute(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,provider,status,refunded,removed_at,created_at,updated_at)
          VALUES ('task',${h.d1 ? '?' : '$1'},'style','short',5,10,'missing','mock','failed',1,'2035','2035','2035')`, [owner])
        inserted = await missingRefundSnapshot(h)
      } })
      await expect(factory(observed.deps)(target, now)).rejects.toThrow()
      expect(observed.calls).toEqual({ read: 2, fail: 0, history: 1 })
      expect(await missingRefundSnapshot(h)).toEqual(inserted)
    } finally { await h.close() }
  }, 30_000)

  for (const phase of ['fail', 'history'] as const) it(`${phase}成功后真实注销再中断，不能见deleted吞掉依赖错误`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, phase === 'fail' ? 'captured' : 'allocated')
    const interrupted = new Error(`fixture interruption after ${phase} and account commit`)
    let afterHook: Awaited<ReturnType<typeof missingRefundSnapshot>> | undefined
    try {
      /** 提交后依赖边界中断注入，不声称这是原生驱动抛错。 */
      const interrupt = async () => {
        await deleteCleanupAccount(h)
        afterHook = await missingRefundSnapshot(h)
        throw interrupted
      }
      const observed = dependencies(h, phase === 'fail' ? { fail: interrupt } : { history: interrupt })
      await expect(factory(observed.deps)(target, now)).rejects.toBe(interrupted)
      expect(observed.calls).toEqual({ read: 1, fail: phase === 'fail' ? 1 : 0, history: phase === 'history' ? 1 : 0 })
      expect(await h.database.first("SELECT status,credits FROM users WHERE id='owner'")).toEqual({ status: 'deleted', credits: 0 })
      expect(await missingRefundSnapshot(h)).toEqual(afterHook)
    } finally { await h.close() }
  }, 30_000)

  for (const phase of ['fail', 'history'] as const) it(`${phase}真实driver错原对象stack传播且所有行零写`, async () => {
    const { h, target } = await setupCleanupRefundFixture(backend, phase === 'fail' ? 'captured' : 'allocated')
    try {
      await h.database.execute('ALTER TABLE credit_ledger RENAME TO refund_history_unavailable')
      const before = await missingRefundSnapshot(h, true), observed = dependencies(h)
      const error: unknown = await factory(observed.deps)(target, now).catch((error: unknown) => error)
      expect(observed.original()).toBeInstanceOf(Error)
      expect(error).toBe(observed.original())
      expect(error instanceof Error ? error.stack : undefined).toBe(observed.stack())
      expect(observed.stack()).toBeTruthy()
      expect(await missingRefundSnapshot(h, true)).toEqual(before)
    } finally { await h.close() }
  }, 30_000)
}
