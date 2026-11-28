import { describe, expect, it } from 'vitest'
import type { BusinessBackend } from './business-harness'
import { cloneInheritanceDonor, inheritedTargets, inheritanceCommand, setupInheritance,
  type InheritanceFactory, type InheritanceHarness } from './media-cleanup-inheritance-fixture'
import { expectedRetentionOutputPlan } from './media-retention-output-fixture'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'

/** 所有17表均读取；原真实退款后的缓存余额仍须等于ledger及grant剩余之和。 */
async function snapshot(h: InheritanceHarness) {
  const rows = await recoveryStoreSnapshot(h)
  expect(Object.keys(rows)).toHaveLength(17)
  for (const user of rows.users) {
    expect(Number(user.credits)).toBe(rows.credit_ledger.filter(row => row.user_id === user.id)
      .reduce((sum, row) => sum + Number(row.delta), 0))
    expect(Number(user.credits)).toBe(rows.credit_grants.filter(row => row.user_id === user.id)
      .reduce((sum, row) => sum + Number(row.remaining), 0))
  }
  return rows
}

/** 明确历史完整output责任，非实际认领或执行；旧来源已removed，不符合首次认领资格。 */
async function addHistoricalOutput(h: InheritanceHarness) {
  const plan = expectedRetentionOutputPlan({ id: 'finished', userId: 'owner', uploadId: 'upload',
    outputKey: 'outputs/final', posterKey: 'outputs/poster', hash: 'hash' }, '2035-01-03T00:00:00.000Z')
  // 存续生成必须已expired；当前NULL键允许由此冻结责任补齐，owner/upload始终一致。
  await h.database.execute("UPDATE generations SET expired_at='2035-01-03T00:00:00.000Z' WHERE id='finished'")
  for (const [table, row] of [['media_cleanup_operations', plan.operation], ['media_cleanup_targets', plan.targets[0]!]] as const) {
    const columns = Object.keys(row)
    await h.database.execute(`INSERT INTO ${table} (${columns.join(',')}) VALUES
      (${columns.map((_, i) => h.d1 ? '?' : `$${i + 1}`).join(',')})`, Object.values(row))
  }
}

/** 只测试真实旧factory；output实现后复用同合同，旧完整payload冲突不能被补键抹平。 */
export function registerMediaCleanupLegacyOutputConflictContract(backend: BusinessBackend, factory: InheritanceFactory) {
  describe(`${backend}旧完整目标集合与成片补键边界`, () => {
    for (const field of ['poster_key', 'r2_key', 'refund_required'] as const) {
      for (const source of ['missing', 'null-pointer'] as const) {
        for (const output of [false, true]) {
          it(`${field}/${source}/output=${output}真实PK整退，不能提前撞来源guard`, async () => {
            const h = await setupInheritance(backend)
            try {
              await cloneInheritanceDonor(h, 'legacy-conflict')
              // 两个旧完整payload只差NULL/P、NULL/O或refund0/1，不能按主键先合并择值。
              await h.database.execute(`UPDATE media_cleanup_targets SET ${field}=${field === 'refund_required' ? '1' : 'NULL'}
                WHERE operation_id='legacy-conflict' AND target_id='finished'`)
              if (source === 'missing') await h.database.execute("DELETE FROM generations WHERE id='finished'")
              else {
                const columns = field === 'poster_key' ? 'share_poster_key=NULL'
                  : field === 'r2_key' ? 'output_r2_key=NULL' : 'output_r2_key=NULL,share_poster_key=NULL'
                // 原行仍removed；对应当前指针NULL令两个旧版本都满足旧borrowed资格。
                await h.database.execute(`UPDATE generations SET ${columns} WHERE id='finished'`)
              }
              if (output) await addHistoricalOutput(h)
              const before = await snapshot(h), observed: unknown[] = []
              const error: unknown = await factory(h, error => observed.push(error))
                .captureReport(inheritanceCommand).catch((error: unknown) => error)
              expect(error).toBeInstanceOf(Error)
              expect(observed).toHaveLength(1)
              expect(error).toBe(observed[0])
              if (!(error instanceof Error)) throw new Error('Expected native legacy target primary-key Error')
              expect(error.stack).toBeTruthy()
              expect(error.message).toContain(h.d1 ? 'UNIQUE constraint failed: media_cleanup_targets.operation_id'
                : 'media_cleanup_targets_pkey')
              if (!h.d1) expect(error).toHaveProperty('code', '23505')
              expect(await snapshot(h)).toEqual(before)
            } finally { await h.close() }
          })
        }
      }
    }

    for (const live of [0, null] as const) it(`旧notify/live不同，投影为0/0后完整等价去重live=${String(live)}`, async () => {
      const h = await setupInheritance(backend)
      try {
        await cloneInheritanceDonor(h, 'equivalent')
        // A是真实捕获live1及通知资格；借来投影后必须消除这些差异，不能改用UNION ALL。
        await h.database.execute(`UPDATE media_cleanup_targets SET notify_owner=0,captured_live=${live === null ? 'NULL' : '0'}
          WHERE operation_id='equivalent'`)
        const before = await snapshot(h)
        const targets = inheritedTargets()
        const operation = { ...h.nextOperation, status: 'prepared', prepared_at: inheritanceCommand.now }
        expect(await factory(h).captureReport(inheritanceCommand)).toEqual({ kind: 'prepared', operation, targets })
        const expected = { ...before,
          media_cleanup_operations: before.media_cleanup_operations.map(row => row.id === operation.id ? operation : row),
          media_cleanup_targets: [...before.media_cleanup_targets, ...targets].sort((a, b) =>
            String(a.operation_id).localeCompare(String(b.operation_id)) || String(a.kind).localeCompare(String(b.kind))
              || String(a.target_id).localeCompare(String(b.target_id))),
        }
        expect(await snapshot(h)).toEqual(expected)
      } finally { await h.close() }
    })
  })
}
