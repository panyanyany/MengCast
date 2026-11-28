import { afterEach, expect, it, vi } from 'vitest'
import { applicationMode, hasBackend } from '../../src/lib/application-mode'
import { resolvePublicBuildConfiguration, resolveStaticSiteConfiguration } from '../../src/build/public-configuration'

it('默认Workers保持相对请求，显式来源才使用固定API地址', () => {
  expect(resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example/' })).toEqual({
    target: 'workers', siteUrl: 'https://site.example', apiUrl: 'https://site.example', relativeApi: true,
  })
  expect(resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example', API_URL: 'https://api.example' })).toMatchObject({
    target: 'workers', apiUrl: 'https://api.example', relativeApi: false,
  })
})

it('VPS直接请求独立API来源，不继承网站的相对API策略', () => {
  expect(resolvePublicBuildConfiguration({ DEPLOY_TARGET: 'vps', SITE_URL: 'https://site.example', API_URL: 'https://api.example/' })).toEqual({
    target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false,
  })
})

it('VPS缺API或与网站同源时拒绝构建', () => {
  for (const API_URL of [undefined, 'https://site.example/', 'https://site.example:443']) {
    expect(() => resolvePublicBuildConfiguration({ DEPLOY_TARGET: 'vps', SITE_URL: 'https://site.example', API_URL }))
      .toThrow('VPS requires a separate public API origin')
  }
})

it.each(['', 'unknown', 'VPS'])('未知目标明确失败：%s', DEPLOY_TARGET => {
  expect(() => resolvePublicBuildConfiguration({ DEPLOY_TARGET, SITE_URL: 'https://site.example' })).toThrow('Invalid DEPLOY_TARGET')
})

it.each(['', 'not a URL', 'https://user:secret@api.example', 'https://api.example/path', 'https://api.example?secret=value', 'file:///tmp/x'])('坏API配置明确失败且不回显值：%s', API_URL => {
  expect(() => resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example', API_URL })).toThrow('Invalid public origin')
})

it('白名单不携带私有字段且构建快照不受源对象后续修改', () => {
  const input = { SITE_URL: 'https://site.example', DATABASE_URL: 'private-database', REDIS_URL: 'private-redis', R2_SECRET_ACCESS_KEY: 'private-key' }
  const result = resolvePublicBuildConfiguration(input)
  input.SITE_URL = 'https://changed.example'
  expect(Object.keys(result).sort()).toEqual(['apiUrl', 'relativeApi', 'siteUrl', 'target'])
  expect(Object.isFrozen(result)).toBe(true)
  expect(result.siteUrl).toBe('https://site.example')
  expect(JSON.stringify(result)).not.toContain('private-')
})

it('纯静态构建角色不装配Cloudflare后端，产物及渲染器拥有独立目录', async () => {
  const { resolveBuildRole } = await import('../../src/build/build-roles')
  const role = resolveBuildRole('static-site', resolvePublicBuildConfiguration({ SITE_URL: 'https://site.example' }))
  expect(role.cloudflare).toBe(false)
  expect(role.prerender).toBe(true)
  expect(role.preview).toEqual({ host: '127.0.0.1' })
  expect(role.build).toEqual({ outDir: 'dist/site', assetsDir: 'assets' })
  expect(role.environments).toEqual({
    client: { build: { outDir: 'dist/site/client', emptyOutDir: true } },
    ssr: { build: { outDir: 'dist/site/render', emptyOutDir: true } },
  })
})


it('纯静态公开配置只投影网站地址，不要求API或后端目标', () => {
  const configuration = resolveStaticSiteConfiguration('https://site.example/')
  expect(configuration).toEqual({ siteUrl: 'https://site.example' })
  expect(Object.isFrozen(configuration)).toBe(true)
  expect(() => resolveStaticSiteConfiguration('https://user:secret@site.example')).toThrow('Invalid public origin')
})

afterEach(() => vi.unstubAllGlobals())

it('命令编译注入静态模式后关闭后端能力，显式完整模式保留后端', () => {
  vi.stubGlobal('__APPLICATION_MODE__', 'static')
  expect(applicationMode()).toBe('static')
  expect(hasBackend()).toBe(false)
  vi.stubGlobal('__APPLICATION_MODE__', 'full')
  expect(applicationMode()).toBe('full')
  expect(hasBackend()).toBe(true)
})

it('未编译注入的现有工具保持完整模式兼容', () => {
  expect(applicationMode()).toBe('full')
  expect(hasBackend()).toBe(true)
})
