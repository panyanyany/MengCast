import type { RefundInput } from '../order-refund-policy'
import type { OrderRow } from '../domain/rows'
import type { PaymentEventRecord } from './fulfillment-store'
import type { PaymentProviderId, PaymentEvent } from './types'

/** 支付回调带事件；后台补登不带事件，两条路径共用业务退款键。 */
export interface RefundCommand {
  orderId: string
  refund: RefundInput
  now: string
  event?: PaymentEventRecord
  /** 后台每请求新动作ID；内部重计划沿用，结果字段由退款存储覆盖。 */
  adminAudit?: { auditId: string; adminUserId: string; detail: Record<string, unknown> }
}

export interface RefundCommitResult {
  status: 'processed' | 'duplicate'
  orderId: string
  note?: string
}

/** 原生退款执行边界；不接收 SQL 或任意事务回调。 */
export interface RefundStore {
  seen(provider: PaymentProviderId, eventId: string): Promise<string | null>
  /** 退款按支付号优先定位续费订单，再匹配本站订单号与支付商。 */
  findOrder(provider: PaymentProviderId, event: Extract<PaymentEvent, { kind: 'refunded' }>): Promise<OrderRow | null>
  /**
   * 在账户锁后或 D1 原子快照断言内重读订单、核对真实账户，再调用公共 planRefund。
   * 积分、批次、余额、订单及可选事件必须同事务提交；重复键不重复回收。
   * 已完成退款收到新事件时，也须原子登记该事件；不能覆盖已有成功记录。
   * mismatch 未入账退款只结案；其它未付款退款抛错，允许支付商重试。
   * 仅已证明的幂等冲突返回 duplicate，未知约束错误保留原异常与堆栈。
   */
  refund(command: RefundCommand): Promise<RefundCommitResult>
  /** 仅保存 failed 记录；不能覆盖成功事件，写入失败不能替换主要退款异常。 */
  recordFailure(event: PaymentEventRecord): Promise<void>
}
