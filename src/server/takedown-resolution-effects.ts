import type { AdminAuditCommand, AdminAuditStore } from './admin-audit-store'
import { notifyTakedownResolution, type NotificationDependencies } from './notifications'
import type { TakedownResolutionResult } from './takedown-resolution'

export interface TakedownResolutionEffectsDependencies {
  audit: AdminAuditStore
  notifications: NotificationDependencies
}
export type TakedownResolutionAuditIdentity = Pick<AdminAuditCommand, 'auditId' | 'now'>

/** 只有本次完成赢家尝试原有独立审计及通知；重放不填补提交后的失败间隙。 */
export async function applyTakedownResolutionEffects(
  deps: TakedownResolutionEffectsDependencies,
  result: TakedownResolutionResult,
  identity: TakedownResolutionAuditIdentity,
): Promise<void> {
  if (result.kind !== 'completed') return
  const { operation } = result
  if (operation.admin_id === null || operation.report_id === null) {
    throw new Error(`Takedown cleanup ${operation.id} missing frozen admin_id or report_id`)
  }
  const outcome = result.action === 'remove' ? 'removed' : 'rejected'
  const detail = {
    generationId: operation.source_id,
    note: operation.resolution_note ?? '',
    ...(result.action === 'remove'
      ? { generations: result.generations, uploads: result.uploads, blocked: result.blocked }
      : {}),
  }
  // 身份和说明只能来自冻结计划；审计未知错原样上抛，不撤销已提交业务或继续通知。
  await deps.audit.append({
    auditId: identity.auditId, now: identity.now, adminUserId: operation.admin_id,
    action: `takedown.${outcome}`, targetType: 'takedown', targetId: operation.report_id, detail,
  })
  // report缺失只跳过举报人；作者责任和原best-effort投递策略仍由通知领域处理。
  await notifyTakedownResolution(deps.notifications, {
    reportId: operation.report_id, report: result.report, outcome,
    owners: result.action === 'remove' ? result.owners : [],
  })
}
