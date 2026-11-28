import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { en } from '#/content/en'

describe('英文账户公开文案', () => {
  it('保留账户、账单和设置的键、状态及参数格式', () => {
    const copy = en(site)
    expect(copy.dashboard.tabs).toEqual({ videos: 'Videos', billing: 'Billing', settings: 'Settings' })
    expect(copy.dashboard.status).toEqual({ queued: 'Queued', processing: 'Rendering', succeeded: 'Ready', failed: 'Failed', expired: 'Expired', removed: 'Removed' })
    expect(copy.dashboard.expiresOn('2030-01-02')).toBe('Available until 2030-01-02')
    expect(copy.billing.expiring(1, 'tomorrow')).toBe('1 credit expires on tomorrow.')
    expect(copy.billing.expiring(8, 'Friday')).toBe('8 credits expire on Friday.')
    expect(copy.billing.refundedLine('$12.00', 20)).toBe('Refunded $12.00 · 20 credits')
    expect(copy.billing.subscription.renewsOn('Monday', '$5')).toBe('Renews on Monday for $5.')
    expect(copy.billing.order.providers.stripe).toBe('Stripe')
    expect(copy.settings.redeemSuccess(1, null)).toBe('Added 1 credit.')
    expect(copy.settings.redeemSuccess(3, 'Friday')).toBe('Added 3 credits, valid until Friday.')
    expect(copy.settings.referralStats(4, 2, 60)).toBe('Signed up: 4 · Purchased: 2 · Credits earned: 60')
  })

  it('每次调用使用传入品牌、保留期和实际订阅套餐', () => {
    // site 使用字面量类型；通过独立配置副本模拟站点定制，不修改全局配置。
    const configured = structuredClone(site)
    Object.assign(configured, { brandName: 'Orbit Studio', subscriptionsEnabled: true, retention: { uploadDays: 3, outputDays: 17 } })
    const subscribed = en(configured)
    expect(subscribed.signIn.title).toBe('Sign in to Orbit Studio')
    expect(subscribed.pricing.title).toBe('Pay as you go, or subscribe')
    expect(subscribed.faq.items.at(-1)?.a).toBe('Uploads are private, used only to make your video and deleted automatically 3 days after upload. Finished videos are kept for 17 days after they finish. Deleting your account removes everything right away.')
    for (const override of [{ subscriptionsEnabled: false }, { plans: [] }]) {
      const variant = structuredClone(configured)
      Object.assign(variant, override, { brandName: 'Second Brand', retention: { uploadDays: 0, outputDays: 0 } })
      const disabled = en(variant)
      expect(disabled.signIn.title).toBe('Sign in to Second Brand')
      expect(disabled.pricing.title).toBe('Pay once, use whenever')
      expect(disabled.faq.items.some((item) => item.q === 'How do I cancel my subscription?')).toBe(false)
      expect(disabled.faq.items.at(-1)?.a).toContain('Finished videos are kept until you delete them.')
      expect(disabled.billing.subscription.title).toBe('Subscription')
      expect(disabled.dashboard.title).toBe('My account')
    }
    expect(subscribed.signIn.title).toBe('Sign in to Orbit Studio')
  })
})
