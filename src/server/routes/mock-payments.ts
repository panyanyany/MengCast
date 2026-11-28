import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono, type Context } from 'hono'
import { findPlan } from '#/config/site'
import { isLocalDevAccess, readJson, requireUser } from '../http'

import { processPaymentEvent, type PaymentEventDependencies } from '../orders'

import type { BillingQueryStore } from '../billing-query-store'
import type { SubscriptionAccountStore } from '../subscription-account-store'
import type { PaidEvent, PaymentEvent } from '../payments/types'
import { addInterval, latestSubscription, publicSubscription } from '../subscriptions'

import { ApiError, createId, nowIso } from '../util'

// 开发支付工具共用真实入账入口，所有处理器先检查本机开发环境。
export interface MockPaymentRouteDependencies {
  billing: BillingQueryStore
  account: SubscriptionAccountStore
  payment: PaymentEventDependencies
  savePaidLookup(orderId: string, event: PaidEvent): Promise<void>
}

export interface MockPaymentLocalPolicy { production: boolean; trustedClientIp(request: Request): string | null }

/** 原生能力必须同时提供可信本机策略；默认Workers继续读取自身真实Env。 */
export function createMockPaymentRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<MockPaymentRouteDependencies, E>, policy: HttpDependencies<MockPaymentLocalPolicy, E>) {
  const routes = new Hono<E>()
  routes.post('/api/mock-payments/complete', async c => {
    const localPolicy = resolveHttpDependencies(policy, c)
    if (!(isLocalDevAccess(c.req, { production: localPolicy.production, clientIp: localPolicy.trustedClientIp(c.req.raw) }))) throw new ApiError(404, 'not_found')
    return completePayment(c, provided)
  })
  routes.post('/api/mock-payments/subscription', async c => {
    const localPolicy = resolveHttpDependencies(policy, c)
    if (!(isLocalDevAccess(c.req, { production: localPolicy.production, clientIp: localPolicy.trustedClientIp(c.req.raw) }))) throw new ApiError(404, 'not_found')
    return subscriptionPayment(c, provided)
  })
  return routes
}

/** Workers 按请求使用现有D1与KV，线索保留一天供主动对账。 */

// mock 支付：模拟支付商回调，走与真实 webhook 完全相同的入账逻辑；amountCents 用于模拟部分退款。
// paid 的可选字段模拟异常回调（e2e 用）：paidAmountCents / paidCurrency / packageId / discounted 和订单不一致，
// orphan 让事件指向不存在的订单，site 模拟共用商户号的其他站点；
// deliver: false 模拟“支付商已收款但 webhook 丢失”：只记下付款，等主动对账（reconcile）查到

async function completePayment<E extends HttpAppContext>(c: Context<E>, provided: HttpDependencies<MockPaymentRouteDependencies, E>) {
  const user = requireUser(c)
  const deps = resolveHttpDependencies(provided, c)
  const body = await readJson<{
    orderId: string
    outcome: 'paid' | 'failed' | 'refunded' | 'dispute_opened' | 'dispute_won' | 'dispute_lost' | 'dispute_closed' | 'fraud_warning'
    disputeId?: string
    eventId: string
    amountCents?: number
    paidAmountCents?: number
    paidCurrency?: string
    packageId?: string
    discounted?: boolean
    orphan?: boolean
    site?: string
    deliver?: boolean
  }>(c)
  const order = await deps.billing.findOrder(body.orderId ?? '', user.id)
  if (!order || order.provider !== 'mock') throw new ApiError(404, 'not_found')
  const outcome = body.outcome ?? 'paid'
  const eventId = body.eventId ?? `mock_${outcome}_${order.id}`
  const paidCents = Number.isInteger(body.paidAmountCents) ? body.paidAmountCents! : order.amount_cents
  const ref = body.orphan ? `${order.id}_orphan` : order.id
  // 订阅套餐的首付：带上订阅信息，周期从现在起算一期
  const plan = findPlan(order.package_id)
  const now = nowIso()
  const subscription = plan
    ? { providerSubscriptionId: `mock_sub_${ref}`, periodStart: now, periodEnd: addInterval(now, plan.interval) }
    : null
  const event: PaymentEvent =
    outcome === 'paid'
      ? {
          kind: 'paid',
          eventId,
          eventType: 'mock.paid',
          orderId: ref,
          providerOrderId: `mock_order_${ref}`,
          providerPaymentId: `mock_pay_${ref}`,
          paidAmount: (paidCents / 100).toFixed(2),
          paidCurrency: body.paidCurrency ?? order.currency,
          paidAmountCents: paidCents,
          packageId: body.packageId ?? order.package_id,
          discounted: body.discounted === true,
          site: body.site ?? null,
          subscription,
        }
      : outcome === 'refunded'
        ? {
            kind: 'refunded',
            eventId,
            eventType: 'mock.refunded',
            orderId: order.id,
            providerPaymentId: order.provider_payment_id,
            refundId: eventId,
            refundAmountCents: Number.isInteger(body.amountCents) && body.amountCents! > 0 ? body.amountCents! : null,
            originalAmountCents: null,
          }
        : outcome === 'fraud_warning'
          ? { kind: 'fraud_warning', eventId,eventType: 'mock.fraud_warning',orderId: order.id,providerPaymentId: order.provider_payment_id }
          : outcome.startsWith('dispute_')
            ? { kind: 'disputed',eventId,eventType: `mock.${outcome}`,orderId: order.id,providerPaymentId: order.provider_payment_id,
              disputeId: body.disputeId ?? `mock_dp_${order.id}`,stage: disputeStage(outcome),amountCents: order.paid_amount_cents ?? order.amount_cents,reason: 'mock' }
            : { kind: 'failed', eventId, eventType: 'mock.failed', orderId: order.id }
  if (body.deliver === false) {
    if (event.kind !== 'paid') throw new ApiError(400, 'invalid_request')
    await deps.savePaidLookup(order.id, { ...event, eventId: `reconcile:${event.providerPaymentId}` })
    return c.json({ status: 'stored', orderId: order.id })
  }
  const result = await processPaymentEvent(deps.payment, 'mock', event, JSON.stringify({ eventId, outcome, orderId: order.id }))
  return c.json(result)
}

// mock 订阅：模拟支付商的续费扣款和状态 webhook（作用于当前用户最近的 mock 订阅）。
// renew 按订阅锁定的价格扣下一期（paidAmountCents 模拟金额不符）；其余动作是状态事件，occurredAt 模拟乱序到达
async function subscriptionPayment<E extends HttpAppContext>(c: Context<E>, provided: HttpDependencies<MockPaymentRouteDependencies, E>) {
  const user = requireUser(c)
  const deps = resolveHttpDependencies(provided, c)
  const body = await readJson<{
    action: 'renew' | 'past_due' | 'recover' | 'cancel_at_period_end' | 'uncancel' | 'canceled' | 'expired'
    eventId?: string
    occurredAt?: string
    paidAmountCents?: number
  }>(c)
  const sub = await latestSubscription(deps.account, user.id)
  if (!sub || sub.provider !== 'mock') throw new ApiError(404, 'subscription_not_found')
  const eventId = body.eventId ?? `mock_${body.action}_${createId('evt')}`
  const firstOrderId = await deps.billing.firstSubscriptionOrderId(sub.id, user.id)
  let event: PaymentEvent
  if (body.action === 'renew') {
    const cents = Number.isInteger(body.paidAmountCents) ? body.paidAmountCents! : sub.amount_cents
    const periodStart = sub.current_period_end ?? nowIso()
    event = {
      kind: 'paid',
      eventId,
      eventType: 'mock.subscription.renewed',
      // 和真实支付商一样，续费事件的 orderId 仍是首单号
      orderId: firstOrderId,
      providerOrderId: sub.provider_subscription_id,
      providerPaymentId: `mock_pay_${eventId}`,
      paidAmount: (cents / 100).toFixed(2),
      paidCurrency: sub.currency,
      paidAmountCents: cents,
      packageId: sub.plan_id,
      site: null,
      subscription: { providerSubscriptionId: sub.provider_subscription_id, periodStart, periodEnd: addInterval(periodStart, sub.interval) },
    }
  } else {
    const states = {
      past_due: { status: 'past_due', cancelAtPeriodEnd: null },
      recover: { status: 'active', cancelAtPeriodEnd: null },
      cancel_at_period_end: { status: 'active', cancelAtPeriodEnd: true },
      uncancel: { status: 'active', cancelAtPeriodEnd: false },
      canceled: { status: 'canceled', cancelAtPeriodEnd: null },
      expired: { status: 'expired', cancelAtPeriodEnd: null },
    } as const
    const state = body.action && body.action in states ? states[body.action as keyof typeof states] : null
    if (!state) throw new ApiError(400, 'invalid_request')
    event = {
      kind: 'subscription',
      eventId,
      eventType: `mock.subscription.${body.action}`,
      orderId: firstOrderId,
      providerSubscriptionId: sub.provider_subscription_id,
      status: state.status,
      cancelAtPeriodEnd: state.cancelAtPeriodEnd,
      periodStart: null,
      periodEnd: null,
      providerCustomerId: null,
      productId: null,
      occurredAt: body.occurredAt ?? nowIso(),
      site: null,
    }
  }
  const result = await processPaymentEvent(deps.payment, 'mock', event, JSON.stringify(body))
  const latest = await latestSubscription(deps.account, user.id)
  return c.json({ ...result, subscription: latest ? publicSubscription(latest) : null })
}


/** 开发模拟只接受明确争议阶段，不把未知outcome转换成账务动作。 */
function disputeStage(outcome: string) {
  const stages = { dispute_opened: 'opened',dispute_won: 'won',dispute_lost: 'lost',dispute_closed: 'closed' } as const
  if (!(outcome in stages)) throw new ApiError(400,'invalid_request')
  return stages[outcome as keyof typeof stages]
}
