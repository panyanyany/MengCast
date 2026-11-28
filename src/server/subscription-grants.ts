import { SubscriptionGrantConflictError, type SubscriptionGrantStore } from './payments/fulfillment-store'
import { planSubscriptionGrant } from './subscription-grant-policy'

export interface SubscriptionGrantDependencies { store: SubscriptionGrantStore }

/** 候选仅提供身份；每个月重新核实资格，快照冲突有界重读，未知故障保持原错。 */
export async function runSubscriptionGrants({ store }: SubscriptionGrantDependencies, options: { now?: number; userId?: string } = {}) {
  const now = new Date(options.now ?? Date.now()).toISOString()
  const candidates = await store.scanDueSubscriptions(now, options.userId)
  let granted = 0
  for (const id of candidates) {
    let owner: string | undefined
    let conflicts = 0
    while (true) {
      const context = await store.findGrantContext(id)
      if (!context) break
      const sub = context.subscription
      if (owner !== undefined && sub.user_id !== owner) throw new Error('Subscription grant owner changed')
      if (options.userId !== undefined && sub.user_id !== options.userId) break
      owner = sub.user_id
      const plan = planSubscriptionGrant(sub, context.order?.status ?? null, now)
      if (plan.kind === 'notDue') break
      try {
        await store.grantSubscriptionMonth({ expected: context, plan, now })
      } catch (error) {
        // 仅本订阅的命名快照冲突允许重规划，防止把未知唯一约束当作成功。
        if (!(error instanceof SubscriptionGrantConflictError) || error.subscriptionId !== id || ++conflicts >= 3) throw error
        continue
      }
      conflicts = 0
      if (plan.kind === 'grantValid') granted++
      if (plan.kind === 'stop') break
    }
  }
  return { checked: candidates.length, granted }
}
