import type { DisputeEvent } from './types'
import type { OrderRow } from '../domain/rows'

export interface DisputedOrder extends OrderRow {
  dispute_id: string | null
  dispute_status: string | null
  dispute_credits: number
  disputed_at: string | null
}
export interface DisputePlan { action: 'duplicate' | 'open' | 'lose' | 'restore' | 'record' | 'ignore'; status: 'open' | 'lost' | 'won'; maxClawback: number; restore: number; expiresAt: string | null }
/** 终态不能被迟到的opened或相反终态覆盖；订阅恢复沿原批次到期时间。 */
export function planDispute(order: DisputedOrder, event: DisputeEvent, now: string, expiresAt: string | null): DisputePlan {
  const same = order.dispute_id === event.disputeId
  const base: DisputePlan = { action: 'ignore', status: 'won', maxClawback: 0, restore: 0, expiresAt }
  if (!same && ['open','lost'].includes(order.dispute_status ?? '')) return base
  if (same && (order.dispute_status === 'lost' || order.dispute_status === 'won')) {
    const duplicate = event.stage === 'opened' || event.stage === order.dispute_status || order.dispute_status === 'won' && event.stage === 'closed'
    return { ...base, action: duplicate ? 'duplicate' : 'ignore' }
  }
  const maxClawback = Math.max(0, order.credits - order.refunded_credits)
  if (event.stage === 'opened') return same ? { ...base, action: 'duplicate' } : { ...base, action: 'open', status: 'open', maxClawback }
  if (event.stage === 'lost') return { ...base, action: 'lose', status: 'lost', maxClawback: same ? 0 : maxClawback }
  const restore = same && order.dispute_status === 'open' && order.status === 'paid' && order.refunded_amount_cents === 0
    && (!order.subscription_id || expiresAt !== null && expiresAt > now) ? order.dispute_credits : 0
  return { ...base, action: restore > 0 ? 'restore' : 'record', restore }
}
