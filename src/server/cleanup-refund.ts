import type { GenerationFailureStore, GenerationRefundHistoryStore } from './generations/failure-store'
import type { MediaCleanupTargetRow } from './media-cleanup-store'

/** 当前单条语句读到的身份，不授予退款或物理清理权限。 */
export interface CleanupRefundIdentity {
  user: { id: string; status: string }
  generation: {
    id: string
    userId: string
    status: string
    refunded: number
    removedAt: string | null
  } | null
}

/** 缺用户返回null；错owner任务也保留，资格由后继共用编排明确核验。 */
export interface CleanupRefundIdentityStore {
  readIdentity(generationId: string, userId: string): Promise<CleanupRefundIdentity | null>
}

/** 清理退款只接领域原生能力，不接环境、通知或对象操作。 */
export interface CleanupRefundDependencies {
  identity: CleanupRefundIdentityStore
  failure: GenerationFailureStore
  history: GenerationRefundHistoryStore
}

/** 每次读都核冻结身份与逻辑失效；普通查询不提供跨调用快照或删除授权。 */
async function readCleanupIdentity(deps: CleanupRefundDependencies, target: MediaCleanupTargetRow): Promise<CleanupRefundIdentity> {
  const identity = await deps.identity.readIdentity(target.target_id, target.user_id)
  if (!identity) throw new Error('Cleanup refund account is missing')
  if (identity.user.id !== target.user_id) throw new Error('Cleanup refund account identity mismatch')
  const generation = identity.generation
  if (generation !== null) {
    if (generation.id !== target.target_id || generation.userId !== target.user_id) {
      throw new Error('Cleanup refund generation identity mismatch')
    }
    if (generation.removedAt === null) throw new Error('Cleanup refund generation is not logically removed')
    if (identity.user.status === 'deleted') throw new Error('Cleanup refund deleted account still has a generation')
  }
  return identity
}

/** 缺行不等于退款完成；原扣费与完整历史通过后，只接受仍缺行或原子注销。 */
async function verifyMissingRefund(deps: CleanupRefundDependencies, target: MediaCleanupTargetRow,
  identity: CleanupRefundIdentity): Promise<'refunded' | 'account_deleted'> {
  if (identity.user.status === 'deleted') return 'account_deleted'
  await deps.history.assertMissingRefund({ generationId: target.target_id, userId: target.user_id })
  // 合法writer不复用ID；历史证明不能授权任何重出现的任务，即使身份看似相同。
  const after = await readCleanupIdentity(deps, target)
  if (after.generation !== null) throw new Error('Cleanup refund generation reappeared after history proof')
  return after.user.status === 'deleted' ? 'account_deleted' : 'refunded'
}

/** 只核单个可信冻结目标退款；原生proof成功后再读身份，不调用通知、对象或SQL。 */
export async function verifyCleanupRefund(deps: CleanupRefundDependencies, target: MediaCleanupTargetRow,
  now: string): Promise<'refunded' | 'account_deleted'> {
  if (target.kind !== 'generation' || target.refund_required !== 1) {
    throw new Error('Cleanup refund target does not require generation refund')
  }
  const before = await readCleanupIdentity(deps, target)
  const generation = before.generation
  if (generation === null) return verifyMissingRefund(deps, target, before)
  if (!((['queued', 'processing'].includes(generation.status) && generation.refunded === 0)
    || (generation.status === 'failed' && generation.refunded === 1))) {
    throw new Error('Cleanup refund generation state mismatch')
  }
  // 只调用一次领域能力；true/false仅描述本次转换，不是清理完成证明。
  // 未知异常直接传播，不能因异常之后账户已注销而吞成成功。
  await deps.failure.fail({ generationId: target.target_id, code: 'content_removed',
    message: 'Removed after a takedown request', now })
  const after = await readCleanupIdentity(deps, target)
  if (after.generation === null) return verifyMissingRefund(deps, target, after)
  if (after.generation.status !== 'failed' || after.generation.refunded !== 1) {
    throw new Error('Cleanup refund generation state mismatch')
  }
  return 'refunded'
}
