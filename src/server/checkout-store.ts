import type { Locale } from '../config/site'
import type { PaymentProviderId } from './payments/types'

/** 价格和归因由服务器解析后传入，持久化层不接受客户端定价指令。 */
export interface PendingCheckoutCommand {
  id: string
  userId: string
  provider: PaymentProviderId
  packageId: string
  credits: number
  amountCents: number
  currency: string
  source: string | null
  medium: string | null
  campaign: string | null
  country: string | null
  device: string | null
  attribution: string | null
  now: string
}

export interface CheckoutOrderCommand {
  orderId: string
  userId: string
  now: string
}

/** 只负责下单持久化，不发积分、不请求支付商、不重复查询订阅资格。 */
export interface CheckoutStore {
  createPending(command: PendingCheckoutCommand): Promise<void>
  saveSession(command: CheckoutOrderCommand & { sessionId: string | null }): Promise<boolean>
  markFailed(command: CheckoutOrderCommand): Promise<boolean>
  rememberLocale(userId: string, locale: Locale): Promise<boolean>
}
