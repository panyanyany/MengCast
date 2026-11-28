import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { zh } from '#/content/zh'

describe('中文账户公开文案', () => {
  it('保留分享、订单状态和账户操作的中文及参数', () => {
    const copy = zh(site)
    expect(copy.dashboard.tabs).toEqual({ videos: '视频', billing: '账单', settings: '设置' })
    expect(copy.dashboard.status).toEqual({ queued: '排队中', processing: '生成中', succeeded: '已完成', failed: '失败', expired: '已过期', removed: '已下架' })
    expect(copy.dashboard.expiresOn('2031-02-03')).toBe('保留至 2031-02-03')
    expect(copy.dashboard.confirmStopSharing).toBe('确定停止分享吗？当前链接会立即对所有人失效。')
    expect(copy.billing.orderStatus.partially_refunded).toBe('部分退款')
    expect(copy.billing.expiring(7, '明天')).toBe('7 积分将于 明天 到期。')
    expect(copy.billing.refundedLine('¥18', 9)).toBe('已退 ¥18 · 9 积分')
    expect(copy.billing.subscription.endsOn('周五')).toBe('已取消续费。套餐在 周五 前仍然有效，之后不会再扣款。')
    expect(copy.settings.redeemSuccess(8, null)).toBe('已到账 8 积分。')
    expect(copy.settings.redeemSuccess(2, '月底')).toBe('已到账 2 积分，有效期至 月底。')
    expect(copy.settings.referralBody(6)).toBe('分享你的邀请链接。好友通过链接注册并完成首次购买后，你获得 6 积分；这笔订单退款时奖励会收回。')
    expect(copy.settings.referralStats(8, 3, 18)).toBe('已注册 8 人 · 已购买 3 人 · 获得 18 积分')
  })

  it('不同站点的品牌、保留期和订阅条件在公开入口独立生效', () => {
    // 独立副本模拟站点参数；账户仅依赖品牌，保留期与套餐仍由页面文案处理。
    const first = structuredClone(site)
    Object.assign(first, { brandName: '星轨工坊', subscriptionsEnabled: true, retention: { uploadDays: 4, outputDays: 16 } })
    const original = zh(first)
    expect(original.signIn.title).toBe('登录 星轨工坊')
    expect(original.pricing.title).toBe('按需购买，或者订阅')
    expect(original.features.items[4].body).toBe('上传的照片私密存储，只用于你的视频生成，并在上传 4 天后自动删除。')
    for (const subscription of [{ subscriptionsEnabled: false }, { plans: [] }]) {
      const other = structuredClone(first)
      Object.assign(other, subscription, { brandName: '另一站', retention: { uploadDays: 0, outputDays: 0 } })
      const copy = zh(other)
      expect(copy.signIn.title).toBe('登录 另一站')
      expect(copy.pricing.title).toBe('一次购买，随时使用')
      expect(copy.features.items[4].body).toBe('上传的照片私密存储，只用于你的视频生成，并保留到你主动删除为止。')
      expect(copy.billing.subscription.title).toBe('订阅')
    }
    expect(original.signIn.title).toBe('登录 星轨工坊')
  })
})
