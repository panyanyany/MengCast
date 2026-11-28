import type { TakedownRecoveryStore } from './takedown-recovery-store'
import { resolveTakedown, type TakedownResolutionDependencies } from './takedown-resolution'
import { applyTakedownResolutionEffects, type TakedownResolutionEffectsDependencies } from './takedown-resolution-effects'
import { createId } from './util'

export interface TakedownRecoveryDependencies {
  store: TakedownRecoveryStore
  resolution: TakedownResolutionDependencies
  effects: TakedownResolutionEffectsDependencies
}

/** 单页持久公平恢复；冷却只限制尝试窗口，业务幂等与唯一完成赢家仍由原生能力保证。 */
export async function runTakedownRecovery(deps: TakedownRecoveryDependencies, input: { now: string }): Promise<void> {
  const { now } = input
  const eligibleBefore = new Date(Date.parse(now) - 5 * 60_000).toISOString()
  const ids = await deps.store.dueIds({ eligibleBefore, limit: 20 })
  const errors: unknown[] = []
  for (const id of ids) {
    // 基础存储故障立即保原对象拒绝；认领必须先持久推进attempt，再进入单项错误边界。
    const operation = await deps.store.claimAttempt({ id, now, eligibleBefore })
    if (operation === null) continue
    try {
      if (operation.kind !== 'takedown'
        || (operation.status !== 'reserved' && operation.status !== 'prepared')
        || !operation.report_id || !operation.admin_id
        || (operation.action !== 'remove' && operation.action !== 'reject')) {
        throw new Error(`Invalid frozen takedown cleanup operation: ${operation.id}`)
      }
      if (operation.action === 'remove' && !operation.source_id) {
        throw new Error(`Takedown cleanup ${operation.id} missing frozen source_id`)
      }
      // 不预查当前举报、来源或管理员资格；nullable报告与reject说明规则交原领域处理。
      const result = await resolveTakedown(deps.resolution, {
        reportId: operation.report_id, action: operation.action, generationId: operation.source_id,
        adminId: operation.admin_id, note: operation.resolution_note, now,
      })
      if (result.kind === 'existing') continue
      if (result.kind !== 'completed') throw new Error(`Takedown cleanup ${operation.id}: ${result.kind}`)
      // 仅本轮实际完成赢家尝试原有effects；审计失败不撤业务提交，后轮不补发。
      await applyTakedownResolutionEffects(deps.effects, result, { auditId: createId('aud'), now })
    } catch (error) {
      console.error(`[takedown-recovery] ${operation.id}`, error)
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Takedown recovery failed')
}
