import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { zh } from '#/content/zh'
import { legalZh } from '#/content/zh/legal'

// 核对共用法务工厂，避免拆分时冻结站点参数或改变退款条件。
describe('中文法务公开文案', () => {
  it('保留政策顺序、退款规则及品牌、保留期和支持邮箱参数', () => {
    const configured = structuredClone(site)
    Object.assign(configured, { brandName: '星轨工坊', supportEmail: 'help@orbit.example', takedownSlaHours: 19, subscriptionsEnabled: true, retention: { uploadDays: 3, outputDays: 17 } })
    const legal = legalZh(configured)
    expect(Object.keys(legal)).toEqual(['updated', 'privacy', 'terms', 'refund'])
    expect(legal.updated).toBe('2026-10-21')
    expect(legal.privacy.title).toBe('隐私政策')
    expect(legal.terms.sections[0].p).toEqual(['星轨工坊 让你通过一张照片制作 AI 短视频。你必须年满 18 周岁（或所在地法定成年年龄）才能使用。'])
    expect(legal.privacy.sections[0].p[0]).toContain('星轨工坊 不会接触你的卡号。')
    expect(legal.privacy.sections.find((section) => section.h === '存储与保留')?.p[0]).toContain('上传的照片在上传 3 天后自动删除，生成的视频在完成 17 天后自动删除；')
    expect(legal.terms.sections.find((section) => section.h === '举报与下架')?.p[0]).toContain('我们会在 19 小时内审核')
    expect(legal.refund.sections[0]).toEqual({ h: '生成失败', p: ['视频生成失败时，积分会自动退回你的余额，无需任何操作。'] })
    expect(legal.refund.sections[1].p).toEqual(['购买后 14 天内且积分包未被使用，可申请退款。请发送邮件至 help@orbit.example 并附上订单号。'])
    expect(legal.refund.sections.find((section) => section.h === '订阅')?.p[0]).toContain('订阅扣款后 14 天内且这笔扣款发放的积分未被使用')
    for (const subscription of [{ subscriptionsEnabled: false }, { plans: [] }]) {
      const changed = structuredClone(configured)
      Object.assign(changed, subscription, { brandName: '另一站', retention: { uploadDays: 0, outputDays: 0 } })
      const variant = legalZh(changed)
      expect(variant.terms.sections[0].p[0]).toContain('另一站 让你通过一张照片')
      expect(variant.privacy.sections.find((section) => section.h === '存储与保留')?.p[0]).toContain('上传的照片保留到你主动删除为止，生成的视频保留到你主动删除为止；')
      expect(variant.refund.sections.some((section) => section.h === '订阅')).toBe(false)
      expect(variant.terms.sections.find((section) => section.h === '积分与支付')?.p).toHaveLength(1)
    }
    expect(legal.terms.sections[0].p[0]).toContain('星轨工坊 让你通过一张照片')
  })

  it('按实际分析、邀请和分享开关披露数据用途', () => {
    const configured = structuredClone(site)
    Object.assign(configured, { analytics: { ga4Id: '', cfBeaconToken: '', umamiWebsiteId: '' }, referralRewardCredits: 0, share: { ...configured.share, enabled: false } })
    const disabled = legalZh(configured).privacy.sections
    const cookies = disabled.find((section) => section.h === 'Cookie 与统计')!.p
    expect(cookies).toHaveLength(3)
    expect(cookies).toContain('我们不使用第三方统计或广告 Cookie。')
    expect(disabled.some((section) => section.h === '分享的视频')).toBe(false)
    Object.assign(configured, { analytics: { ga4Id: 'G-TEST', cfBeaconToken: 'beacon', umamiWebsiteId: 'umami' }, referralRewardCredits: 5, share: { ...configured.share, enabled: true } })
    const enabled = legalZh(configured).privacy.sections
    const enabledCookies = enabled.find((section) => section.h === 'Cookie 与统计')!.p
    expect(enabledCookies).toHaveLength(7)
    expect(enabledCookies[1]).toContain('它只在统计 Cookie 开启时写入，关闭时一并删除。')
    expect(enabledCookies[3]).toContain('vt_ref，最多保留 30 天，注册后即删除')
    expect(enabledCookies[4]).toBe('我们用 Cloudflare Web Analytics 统计页面浏览量，它不使用 Cookie，也不会跨网站追踪你。')
    expect(enabledCookies[5]).toContain('我们用 Umami 统计访问量，它从我们自己的域名加载')
    expect(enabledCookies[6]).toContain('统计同意生效前不会加载 Google Analytics')
    expect(enabledCookies[6]).toContain('更新同意状态并删除这些 Cookie')
    expect(enabledCookies[6]).toContain('可能继续发送无 Cookie 的统计信号')
    expect(enabled.some((section) => section.h === '分享的视频')).toBe(true)
    expect(enabled.find((section) => section.h === '服务提供方')?.p[0]).toContain('；另有上文所述的统计服务。')
  })
})

// 新标签直接加载的披露不能沿用旧 GA4 的“同意后加载”说明。
it.each(['', 'clarity-test'])('新标签及Clarity组合说明无Cookie信号：%s', clarityId => {
  const configured = structuredClone(site)
  Object.assign(configured.analytics, { googleTagId: 'GTM-TEST123', ga4Id: '', clarityId })
  const content = zh(configured)
  expect(content.consent.body).toContain('Google 标签会立即加载，在接受前或拒绝后仍可能发送无 Cookie 的统计信号。')
  expect(content.consent.bodyOptOut).toContain('Google 标签会立即加载，在接受前或拒绝后仍可能发送无 Cookie 的统计信号。')
  const privacy = legalZh(configured).privacy.sections.flatMap(section => section.p).join(' ')
  expect(privacy).toContain('我们用 Google Analytics 生成使用情况报告。Google 标签会立即加载，统计 Cookie 关闭时仍可能发送无 Cookie 的统计信号。统计 Cookie 开启时，它会写入 Cookie（例如 _ga），Google 会处理你的 IP 地址和设备信息。在页脚“Cookie 设置”中关闭时，我们会更新同意状态并删除这些 Cookie；标签仍保留在本页。')
})
