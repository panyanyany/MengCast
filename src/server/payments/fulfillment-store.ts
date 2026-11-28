import type { SubscriptionGrantPlan } from '../subscription-grant-policy'
import type { LedgerEntry } from '../domain/ledger'
import type { OrderRow, SubscriptionRow } from '../domain/rows'
import type { PaidEvent, PaymentEvent, PaymentProviderId } from './types'

export interface PaymentEventRecord {
  provider: PaymentProviderId
  eventId: string
  eventType: string
  orderId: string | null
  status: 'processed' | 'ignored' | 'failed' | 'orphan' | 'mismatch'
  error: string | null
  payload: string
  now: string
}
/** 续费使用完整订阅快照；适配层须在锁后核对，再原子写入订单、积分和状态。 */
export interface SubscriptionRenewalCommand {
  expected: SubscriptionRow
  order: { id: string; status: 'paid' | 'pending'; event: PaidEvent; now: string }
  subscription: Pick<SubscriptionRow, 'current_order_id' | 'current_period_start' | 'current_period_end' | 'grants_done' |
    'next_grant_at' | 'provider_customer_id' | 'status' | 'cancel_at_period_end' | 'updated_at'>
  // 待处理订单只记录付款异常；仅 paid 命令执行该入账及订阅更新。
  ledger: LedgerEntry
}
/** 状态计划保留完整输入；旧事件也须由后续执行器校验快照并原子登记。 */
export interface SubscriptionStateCommand {
  expected: SubscriptionRow
  // update.state_at 为 null 表示事件无有效时间，保留现有水位且不按时间拒绝。
  update: Pick<SubscriptionRow, 'status' | 'cancel_at_period_end' | 'current_period_start' | 'current_period_end' |
    'provider_customer_id' | 'plan_id' | 'interval' | 'credits_per_month' | 'amount_cents' | 'currency' |
    'next_grant_at' | 'ended_at' | 'state_at' | 'updated_at'> | null
  alignment?: { subscriptionId: string; orderId: string; periodStart: string; periodEnd: string; expiresAt: string }
}
interface PaymentCommitContext {
  accountIds: readonly string[]
  event: PaymentEventRecord
}
interface PaymentOrderWrite {
  expected?: Pick<OrderRow, 'id' | 'user_id' | 'provider' | 'package_id' | 'credits' | 'amount_cents' | 'currency'>
  id: string
  event: PaidEvent
  now: string
}
/** kind 排除非法字段组合；账户、金额与锁后快照仍由事务边界核验。 */
export type PaymentOrderCommit = PaymentCommitContext & (
  | { kind: 'payment'; ledger: LedgerEntry; order: PaymentOrderWrite & { mode: 'paid' }; referralCredits?: number; activation?: never }
  | { kind: 'mismatch'; order: PaymentOrderWrite & { mode: 'mismatch' }; ledger?: never; referralCredits?: never; activation?: never }
  | { kind: 'activation'; ledger: LedgerEntry; order: PaymentOrderWrite & { mode: 'paid' }; referralCredits?: number;
      activation: { subscription: SubscriptionRow; order: Pick<OrderRow, 'id' | 'user_id' | 'package_id' | 'credits' | 'amount_cents' | 'currency'> } }
)
export type PaymentEventCommit = PaymentCommitContext & { kind: 'event' }
export type PaymentRenewalCommit = PaymentCommitContext & { kind: 'renewal'; renewal: SubscriptionRenewalCommand }
export type PaymentStateCommit = PaymentCommitContext & { kind: 'state'; state: SubscriptionStateCommand }
export type PaymentCommit = PaymentOrderCommit | PaymentEventCommit | PaymentRenewalCommit | PaymentStateCommit
/** 只接收业务已决定的写入，不判断金额、商品或重放结果。 */
export interface PaymentFulfillmentStore {
  seen(provider: PaymentProviderId, eventId: string): Promise<string | null>
  findOrder(provider: PaymentProviderId, event: PaidEvent | Extract<PaymentEvent, { kind: 'failed' }>): Promise<OrderRow | null>
  findSubscription(provider: PaymentProviderId, remoteId: string): Promise<SubscriptionRow | null>
  findPaidOrder(provider: PaymentProviderId, paymentId: string): Promise<OrderRow | null>
  hasSubscriptionPurchase(order: Pick<OrderRow, 'id' | 'user_id' | 'credits'>, remoteId?: string): Promise<boolean>
  hasPurchase(order: Pick<OrderRow, 'id' | 'user_id' | 'credits'>): Promise<boolean>
  commit(command: PaymentCommit): Promise<{ orderChanges: number; eventChanges: number }>
  failPendingOrder(command: { order: Pick<OrderRow, 'id' | 'user_id' | 'provider'>; event: PaymentEventRecord }): Promise<void>
  recordFailure(event: PaymentEventRecord): Promise<void>
}

/** 成功提交后由公共业务调用；平台入口提供通知实现。 */
export interface PaymentNotifications {
  notifyPaid(orderId: string): Promise<void>
}

/** 锁后订单状态或快照已变化；调用方仍须验证完整入账身份才能判为重复。 */
export class SubscriptionActivationConflictError extends Error {
  constructor(readonly orderId: string) {
    super('Subscription activation order changed')
    this.name = 'SubscriptionActivationConflictError'
  }
}

/** 锁后续费输入已变化；必须重新规划，不能把任意约束错误当作成功重放。 */
export class SubscriptionRenewalConflictError extends Error {
  constructor(readonly subscriptionId: string) {
    super('Subscription renewal snapshot changed')
    this.name = 'SubscriptionRenewalConflictError'
  }
}

/** 账户锁后付款规划已失效；必须重读终态，不能让陈旧账务继续提交。 */
export class PaymentOrderConflictError extends Error {
  constructor(readonly orderId: string) {
    super('Payment order snapshot changed')
    this.name = 'PaymentOrderConflictError'
  }
}

/** 状态输入在提交前已推进；调用方须重新读取订阅并规划。 */
export class SubscriptionStateConflictError extends Error {
  constructor(readonly subscriptionId: string) {
    super('Subscription state snapshot changed')
    this.name = 'SubscriptionStateConflictError'
  }
}

/** 补发必须以新读到的订阅和真实当期订单作为同一事务的资格证明。 */
export interface SubscriptionGrantContext {
  subscription: SubscriptionRow
  order: Pick<OrderRow, 'id' | 'user_id' | 'provider' | 'status' | 'subscription_id' | 'credits'> | null
}
export interface SubscriptionGrantCommand {
  expected: SubscriptionGrantContext
  plan: Exclude<SubscriptionGrantPlan, { kind: 'notDue' }>
  now: string
}
/** Cron 的独立能力；候选扫描不代表仍有资格，不需要伪造支付事件。 */
export interface SubscriptionGrantStore {
  scanDueSubscriptions(now: string, userId?: string): Promise<string[]>
  findGrantContext(subscriptionId: string): Promise<SubscriptionGrantContext | null>
  grantSubscriptionMonth(command: SubscriptionGrantCommand): Promise<void>
}

/** 提交前订阅或当期订单已改变，调用方须重新读取资格并规划。 */
export class SubscriptionGrantConflictError extends Error {
  constructor(readonly subscriptionId: string) {
    super('Subscription grant snapshot changed')
    this.name = 'SubscriptionGrantConflictError'
  }
}
