import { expect, it, vi } from 'vitest'
import { staticScriptHashes, staticSecurityHeaders } from '../../src/build/static-csp'
import { contentSecurityPolicy, staticContentSecurityPolicy } from '../../src/server/csp'

it('按真实UTF8脚本文本生成hash，重复去重且换行遵守HTML文本规则', () => {
  expect(staticScriptHashes(['console.log("图😀")'])).toEqual(["'sha256-J3+N8/MgnbXEZsKJenWz4mbeqZuqqkqXiDhYDT1TM58='"])
  expect(staticScriptHashes(['a\nb', 'a\r\nb', 'a\rb'])).toEqual(["'sha256-fhj3NzEbLcOy8mndeDlrA1HxT7Zu+oefdoyyMYGIPHg='"])
  expect(staticScriptHashes(['a', 'b'])).toEqual(staticScriptHashes(['b', 'a', 'a']))
  expect(staticScriptHashes(['&amp;'])).not.toEqual(staticScriptHashes(['&']))
})

it('静态Report-Only覆盖固定API fetch/媒体与上报，不加固定nonce或script unsafe-inline', () => {
  const headers = staticSecurityHeaders(['console.log("图😀")'], 'https://api.example')
  const policy = headers['Content-Security-Policy-Report-Only']
  const directives = Object.fromEntries(policy.split('; ').map(value => { const [name, ...sources] = value.split(' '); return [name, sources] }))
  expect(directives['script-src']).toContain("'sha256-J3+N8/MgnbXEZsKJenWz4mbeqZuqqkqXiDhYDT1TM58='")
  expect(directives['script-src']).not.toContain("'unsafe-inline'")
  expect(policy).not.toContain('nonce-')
  for (const name of ['connect-src', 'img-src', 'media-src']) expect(directives[name]).toContain('https://api.example')
  expect(directives['report-uri']).toEqual(['https://api.example/api/csp-report'])
  expect(headers).not.toHaveProperty('Content-Security-Policy')
  expect(headers).not.toHaveProperty('Cache-Control')
  expect(headers['X-Content-Type-Options']).toBe('nosniff')
  expect(headers['Permissions-Policy']).toContain('camera=()')
})

it('原nonce政策及全部默认第三方/样式指令不因静态目标丢失', () => {
  const old = contentSecurityPolicy('request-nonce')
  const current = staticContentSecurityPolicy([], 'https://api.example')
  expect(old).toContain("'nonce-request-nonce'")
  const directives = (policy: string) => Object.fromEntries(policy.split('; ').map(value => { const [name, ...sources] = value.split(' '); return [name, sources] }))
  const before = directives(old), after = directives(current)
  for (const name of ['script-src', 'connect-src', 'img-src']) {
    for (const source of before[name]!.filter(source => !source.startsWith("'nonce-"))) expect(after[name]).toContain(source)
  }
  for (const name of ['default-src', 'style-src', 'frame-src', 'frame-ancestors', 'base-uri', 'object-src']) expect(after[name]).toEqual(before[name])
})

it.each(['https://user:secret@api.example', 'https://api.example/path', 'https://api.example?x=1', 'javascript:alert(1)'])('非固定公开origin不能注入header：%s', origin => {
  expect(() => staticSecurityHeaders(['a'], origin)).toThrow('Invalid public origin')
})

it('调用方不能传入unsafe-inline、nonce或换行伪hash扩展脚本权限', () => {
  for (const hash of ["'unsafe-inline'", "'nonce-fixed'", "'sha256-x'", "'sha256-x'\r\nX-Header: yes"]) {
    expect(() => staticContentSecurityPolicy([hash], 'https://api.example')).toThrow('Invalid static script hash')
  }
})

it('静态登录表单仅放行固定API和Google授权跳转', () => {
  const policy = staticContentSecurityPolicy([], 'https://api.example')
  const action = policy.split('; ').find(value => value.startsWith('form-action '))
  expect(action).toBe("form-action 'self' https://api.example https://accounts.google.com")
})

it('纯静态策略不向后端上报，只放行显式统计来源', async () => {
  const { staticSiteSecurityHeaders } = await import('../../src/build/static-csp')
  const policy = staticSiteSecurityHeaders(['one()'], 'https://site.example', 'https://stats.example/script.js')['Content-Security-Policy-Report-Only']
  expect(policy).not.toContain('report-uri')
  expect(policy).not.toContain('/api/')
  expect(policy).toContain('https://stats.example')
  expect(policy).not.toContain("'unsafe-inline'; script-src")
  expect(() => staticSiteSecurityHeaders([], 'https://site.example', 'https://user:secret@stats.example/x')).toThrow('Invalid Umami script URL')
})


it('完整模式的nonce策略同样允许公开Umami脚本和收集端点', async () => {
  const { site } = await import('../../src/config/site')
  const { contentSecurityPolicy } = await import('../../src/server/csp')
  vi.spyOn(site.analytics, 'umamiScriptUrl', 'get').mockReturnValue('https://stats.example/script.js' as typeof site.analytics.umamiScriptUrl)
  try {
    const directives = contentSecurityPolicy('request').split('; ')
    expect(directives.find(value => value.startsWith('script-src '))).toContain('https://stats.example')
    expect(directives.find(value => value.startsWith('connect-src '))).toContain('https://stats.example')
  } finally { vi.restoreAllMocks() }
})
