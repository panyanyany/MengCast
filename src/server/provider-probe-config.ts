import type { PaymentConfiguration } from './payments'
import type { PaymentProvider } from './payments/types'
import type { ModerationConfiguration } from './moderation'
import type { VideoBalanceConfiguration } from './video-balance'

/** 复用各商家已定义的普通字段；不携带Workers绑定或宿主资源。 */
export type ProviderProbeConfiguration = PaymentConfiguration & ModerationConfiguration & VideoBalanceConfiguration
/** Waffo沿既有签名查单实现；选择器由宿主真实支付服务提供。 */
export type ProbePaymentProvider = (override: string) => Pick<PaymentProvider, 'fetchPaidEvent'>
