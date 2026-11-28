import type { OrderRow } from './domain/rows'

export interface ReconcileClaimCommand {
  orderId: string
  now: string
  cutoff: string
}

export type ReconcileClaimResult =
  | { status: 'claimed'; order: OrderRow }
  | { status: 'review' | 'throttled' | 'skipped' }

/** 认领与复核标记由同一条件更新判断；调用方只能使用返回的新订单查单。 */
export interface ReconcileStore {
  claim(command: ReconcileClaimCommand): Promise<ReconcileClaimResult>
}

/** 只读候选不授予查单或入账权限；claim仍复核最新订单。 */
export interface ReconcileCandidateStore {
  scanDue(command: { now: string; userId?: string }): Promise<OrderRow[]>
}
