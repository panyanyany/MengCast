/** 归因只是营销上下文，不授予价格、付款状态或权限。 */
export const ATTRIBUTION_HEADER = 'X-VT-Attribution'
export const OAUTH_ATTRIBUTION_COOKIE = 'oauth_attr'
export const NO_ATTRIBUTION = 'none'

/** 明确无归因也要传递，防止接收端回退到旧Cookie；长度给短期Cookie留空间。 */
export function attributionSignal(value: unknown): string {
  return typeof value === 'string' && value.length <= 3500 && /^[A-Za-z0-9_-]+$/.test(value) ? value : NO_ATTRIBUTION
}
