import { expect, it } from 'vitest'
import { analyticsScriptAddress } from '../../src/lib/public-configuration'
import { resolvePublicBuildConfiguration } from '../../src/build/public-configuration'
import { staticContentSecurityPolicy } from '../../src/server/csp'

it('默认Workers统计保相对同源/s，不影响/api角色边界', () => {
  const configuration = resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example' })
  expect(analyticsScriptAddress(configuration)).toBe('/s/script.js')
})

it('VPS或显式API使用固定统计路径与同一CSP脚本origin', () => {
  for (const target of ['workers', 'vps']) {
    const configuration = resolvePublicBuildConfiguration({ DEPLOY_TARGET: target, SITE_URL: 'https://site.example', API_URL: 'https://api.example' })
    const source = analyticsScriptAddress(configuration)
    expect(source).toBe('https://api.example/s/script.js')
    const directives = Object.fromEntries(staticContentSecurityPolicy([], configuration.apiUrl).split('; ').map(value => {
      const [name, ...values] = value.split(' ')
      return [name, values]
    }))
    expect(directives['script-src']).toContain(new URL(source).origin)
    expect(directives['connect-src']).toContain(new URL(source).origin)
    expect(directives['script-src']).not.toContain('*')
    expect(directives['script-src']).not.toContain("'unsafe-inline'")
  }
})

it('统计构造器不能将私有实例、路径或凭据注入公开脚本源', () => {
  for (const apiUrl of ['https://user:secret@api.example', 'https://api.example/private', 'https://api.example?x=1']) {
    expect(() => analyticsScriptAddress({ target: 'vps', siteUrl: 'https://site.example', apiUrl, relativeApi: false })).toThrow('Invalid public origin')
  }
})
