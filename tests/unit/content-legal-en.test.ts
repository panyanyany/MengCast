import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { en } from '#/content/en'
import { legalEn } from '#/content/en/legal'

// 核对共用法务工厂的配置变化；独立工具可以在站点内容层提供自己的政策。
describe('英文法务公开文案', () => {
  it('保留政策顺序、固定退款规则和传入站点参数', () => {
    const configured = structuredClone(site)
    Object.assign(configured, { brandName: 'Orbit Studio', supportEmail: 'help@orbit.example', takedownSlaHours: 19, subscriptionsEnabled: true, retention: { uploadDays: 3, outputDays: 17 } })
    const legal = legalEn(configured)
    expect(Object.keys(legal)).toEqual(['updated', 'privacy', 'terms', 'refund'])
    expect(legal.updated).toBe('2026-10-21')
    expect(legal.privacy.title).toBe('Privacy Policy')
    expect(legal.terms.sections[0].p).toEqual(['Orbit Studio lets you create short AI videos from a photo. You must be at least 18 years old, or the age of majority where you live, to use it.'])
    expect(legal.privacy.sections[0].p[0]).toContain('Orbit Studio never sees your card number.')
    expect(legal.privacy.sections.find((section) => section.h === 'Storage and retention')?.p[0]).toContain('Uploaded photos are deleted automatically 3 days after upload and generated videos are kept for 17 days after they finish,')
    expect(legal.terms.sections.find((section) => section.h === 'Reports and removal')?.p[0]).toContain('within 19 hours.')
    expect(legal.refund.sections[0]).toEqual({ h: 'Failed renders', p: ['If a video fails to render, the credits are returned to your balance automatically. No action is needed.'] })
    expect(legal.refund.sections[1].p).toEqual(['You can request a refund of a credit pack within 14 days of purchase if none of its credits have been used. Email help@orbit.example with your order ID.'])
    expect(legal.refund.sections.some((section) => section.h === 'Subscriptions')).toBe(true)
    const changed = structuredClone(configured)
    Object.assign(changed, { brandName: 'Second Brand', subscriptionsEnabled: false, retention: { uploadDays: 0, outputDays: 0 } })
    const variant = legalEn(changed)
    expect(variant.terms.sections[0].p[0]).toContain('Second Brand lets you create')
    expect(variant.privacy.sections.find((section) => section.h === 'Storage and retention')?.p[0]).toContain('Uploaded photos are kept until you delete them and generated videos are kept until you delete them,')
    expect(variant.refund.sections.some((section) => section.h === 'Subscriptions')).toBe(false)
    expect(variant.terms.sections.find((section) => section.h === 'Credits and payments')?.p).toHaveLength(1)
    expect(legal.terms.sections[0].p[0]).toContain('Orbit Studio lets you create')
  })

  it('按实际分析、邀请和分享开关披露数据用途', () => {
    const configured = structuredClone(site)
    Object.assign(configured, { analytics: { ga4Id: '', cfBeaconToken: '', umamiWebsiteId: '' }, referralRewardCredits: 0, share: { ...configured.share, enabled: false } })
    const disabled = legalEn(configured).privacy.sections
    const cookies = disabled.find((section) => section.h === 'Cookies and analytics')!.p
    expect(cookies).toHaveLength(3)
    expect(cookies).toContain('We do not use third-party analytics or advertising cookies.')
    expect(disabled.some((section) => section.h === 'Shared videos')).toBe(false)
    Object.assign(configured, { analytics: { ga4Id: 'G-TEST', cfBeaconToken: 'beacon', umamiWebsiteId: 'umami' }, referralRewardCredits: 5, share: { ...configured.share, enabled: true } })
    const enabled = legalEn(configured).privacy.sections
    const enabledCookies = enabled.find((section) => section.h === 'Cookies and analytics')!.p
    expect(enabledCookies).toHaveLength(7)
    expect(enabledCookies[1]).toContain('It is only set while analytics cookies are on, and turning them off deletes it.')
    expect(enabledCookies[3]).toContain('vt_ref, kept for up to 30 days')
    expect(enabledCookies[4]).toBe('We count page views with Cloudflare Web Analytics, which does not use cookies or track you across websites.')
    expect(enabledCookies[5]).toContain('We count visits with Umami, a cookie-free analytics tool')
    expect(enabledCookies[6]).toContain('Google Analytics is not loaded until analytics consent is granted')
    expect(enabledCookies[6]).toContain('updates consent and deletes these cookies')
    expect(enabledCookies[6]).toContain('may send measurements without cookies')
    expect(enabled.some((section) => section.h === 'Shared videos')).toBe(true)
    expect(enabled.find((section) => section.h === 'Service providers')?.p[0]).toContain(', and the analytics services described above.')
  })
})

// 新标签直接加载的披露不能沿用旧 GA4 的“同意后加载”说明。
it.each(['', 'clarity-test'])('新标签及Clarity组合说明无Cookie信号：%s', clarityId => {
  const configured = structuredClone(site)
  Object.assign(configured.analytics, { googleTagId: 'GTM-TEST123', ga4Id: '', clarityId })
  const content = en(configured)
  expect(content.consent.body).toContain('The Google tag loads immediately and may send measurements without cookies before you accept or after you reject.')
  expect(content.consent.bodyOptOut).toContain('The Google tag loads immediately and may send measurements without cookies before you accept or after you reject.')
  const privacy = legalEn(configured).privacy.sections.flatMap(section => section.p).join(' ')
  expect(privacy).toContain('We use Google Analytics to produce usage reports. The Google tag loads immediately, even while analytics cookies are off, and may send measurements without cookies. While analytics cookies are on, it sets cookies (such as _ga); Google processes your IP address and device information. Turning it off under “Cookie settings” in the footer updates consent and deletes these cookies. The tag remains loaded on the page.')
})
