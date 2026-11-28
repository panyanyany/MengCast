// 浏览器和服务端共用的公开响应契约；不得引用平台类型或数据库私有字段。

export type PublicUser = {
  id: string
  email: string
  name: string | null
  avatarUrl: string | null
  role: 'user' | 'admin'
  credits: number
  createdAt: string
}

export type ClientConfig = {
  googleClientId: string | null
  devLogin: boolean
  paymentProvider: string
  turnstileSiteKey: string | null
  // 后台运营参数里的维护模式和全站公告（按语言，空字符串表示不显示）
  notice: { maintenance: boolean; checkoutPaused: boolean; announcement: Partial<Record<string, string>> }
}

export type Generation = {
  id: string
  templateId: string
  durationId: string
  durationSeconds: number
  creditsCost: number
  status: 'queued' | 'processing' | 'succeeded' | 'failed'
  errorCode: string | null
  refunded: boolean
  createdAt: string
  completedAt: string | null
  videoUrl: string | null
  expired: boolean
  removed: boolean
  expiresAt: string | null
  // 公开分享链接 /v/<shareId>，未分享时为 null
  shareId: string | null
}

export type Order = {
  id: string
  provider: string
  packageId: string
  credits: number
  amountCents: number
  currency: string
  paidAmountCents: number | null
  paidCurrency: string | null
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'canceled'
  refundedAmountCents: number // >0 且 status=paid 表示部分退款
  refundedCredits: number
  createdAt: string
  paidAt: string | null
  refundedAt: string | null
  subscriptionId: string | null
}

export type Subscription = {
  id: string
  provider: string
  planId: string
  interval: 'month' | 'year'
  creditsPerMonth: number
  amountCents: number
  currency: string
  status: 'active' | 'past_due' | 'canceled' | 'expired'
  cancelAtPeriodEnd: boolean
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  nextGrantAt: string | null
  createdAt: string
  endedAt: string | null
}

export type LedgerEntry = {
  id: string
  delta: number
  reason: string
  ref_id: string | null
  note: string | null
  created_at: string
}

export type ExpiringCredits = { credits: number; expiresAt: string }



// 浏览器与服务端共用的公开响应值域，不引用服务端实现。
export type ShareView =
  | {
      state: 'ok'
      id: string
      videoUrl: string
      posterUrl: string | null
      durationSeconds: number
      createdAt: string
      expiresAt: string | null
    }
  | { state: 'missing' | 'expired' | 'removed' }


// 浏览器与服务端共用的公开响应值域，不引用服务端实现。
export type ReconcileStatus =
  | 'processed' // 查到付款并入账
  | 'duplicate' // 查到付款，但已经入过账
  | 'orphan'
  | 'mismatch' // 查到付款，但金额/商品不符，没有入账（等人工核对）
  | 'ignored'
  | 'unpaid' // 支付商那边还没有成功的付款
  | 'throttled' // 距上次查单太近，或其他请求正在查
  | 'review' // 已有金额/商品不符的付款事件，等人工处理，不再自动查
  | 'skipped' // 订单已是终态，或支付商不支持查单
