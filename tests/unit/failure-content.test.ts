import { describe, expect, it } from 'vitest'
import { site } from '#/config/site'
import { en } from '#/content/en'
import { zh } from '#/content/zh'
import { ApiProtocolError, errorCode } from '#/lib/api'

// 使用真实站点文案和公开错误映射，确保协议故障不会落入登录或通用网络提示。
describe('双语故障提示', () => {
  it.each([['en', en(site)], ['zh', zh(site)]] as const)('%s 协议异常有专用可重试说明', (_, copy) => {
    const code = errorCode(new ApiProtocolError(200, new SyntaxError('private body')))
    expect(copy.errors[code]).toEqual(expect.any(String))
    expect(copy.errors[code]).not.toBe(copy.errors.network_error)
    expect(copy.errors[code]).not.toBe(copy.errors.unauthorized)
    expect(copy.errors[code]).not.toContain('private body')
  })

  it('英文分别说明首次失败、旧数据和暂停操作，不误报未登录', () => {
    const copy = en(site)
    expect(copy.common.loadFailed).toContain(site.brandName)
    expect(copy.common.loadFailed).toMatch(/load data.*Try again/)
    expect(copy.common.refreshFailed).toMatch(/Previously loaded data for this account is still shown/)
    expect(copy.common.staleData).toMatch(/out of date/)
    expect(copy.common.submitPaused).toMatch(/paused until the connection recovers/)
    expect(copy.common.retry).toBe('Try again')
    expect(copy.errors.invalid_response).toMatch(/invalid response.*Try again/)
    expect(copy.common.loadFailed).not.toBe(copy.common.signInRequired)
  })

  it('中文分别说明首次失败、当前账号旧数据和暂停操作', () => {
    const copy = zh(site)
    expect(copy.common.loadFailed).toContain(site.brandName)
    expect(copy.common.loadFailed).toMatch(/无法加载.*重试/)
    expect(copy.common.refreshFailed).toMatch(/仍显示当前账号之前加载的数据/)
    expect(copy.common.staleData).toMatch(/不是最新/)
    expect(copy.common.submitPaused).toMatch(/连接恢复前.*暂停/)
    expect(copy.common.retry).toBe('重试')
    expect(copy.errors.invalid_response).toMatch(/格式有误.*重试/)
    expect(copy.common.loadFailed).not.toBe(copy.common.signInRequired)
  })

  it('模板派生站的故障说明使用各自品牌，且不改写原站文案', () => {
    const derived = structuredClone(site)
    // 站点导出保留字面量类型；仅在独立副本上构造另一个站点的运行时配置。
    Object.defineProperty(derived, 'brandName', { value: 'Orbit Studio' })
    for (const make of [en, zh]) {
      const original = make(site)
      const other = make(derived)
      expect(other.common.loadFailed).toContain('Orbit Studio')
      expect(original.common.loadFailed).toContain(site.brandName)
      expect(other.common.refreshFailed).toBe(original.common.refreshFailed)
      expect(other.errors.invalid_response).toBe(original.errors.invalid_response)
    }
  })
})
