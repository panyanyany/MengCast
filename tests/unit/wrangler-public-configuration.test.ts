import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readWranglerConfig, publicWranglerValues } from '../../src/build/wrangler-configuration'
import { resolvePublicBuildConfiguration } from '../../src/build/public-configuration'

/** 真实临时JSONC文件验证生产和预发配置读取；不访问Cloudflare或私有环境。 */
function using(run: (file: string) => void) {
  const base = '.tmp/static-frontend-vps-api/wrangler-public-tests'
  mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'case-')), file = join(directory, 'wrangler.jsonc')
  try { run(file) } finally { rmSync(directory, { recursive: true, force: true }) }
}

it('JSONC注释和尾逗号保持可读，公开投影绝不传播私有vars或bindings', () => {
  using(file => {
    writeFileSync(file, `{
      // 只为测试提供合成私有哨兵，不能进入公开配置。
      "vars": { "SITE_URL": "https://site.example", "API_URL": "https://api.example", "DEPLOY_TARGET": "vps", "DATABASE_URL": "private-database-marker", },
      "secret": "private-secret-marker", "d1_databases": [{"binding":"DB"}],
    }`)
    const configuration = readWranglerConfig(file)
    expect(configuration.d1_databases).toEqual([{ binding: 'DB' }])
    const values = publicWranglerValues(configuration)
    expect(values).toEqual({ SITE_URL: 'https://site.example', API_URL: 'https://api.example', DEPLOY_TARGET: 'vps' })
    const publicConfiguration = resolvePublicBuildConfiguration(values)
    expect(publicConfiguration).toEqual({ target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
    expect(JSON.stringify(publicConfiguration)).not.toContain('private-')
  })
})

it('默认未登记目标仍Workers相对请求，显式公开覆盖可供独立构建', () => {
  const values = publicWranglerValues({ vars: { SITE_URL: 'http://localhost:3000', DEPLOY_TARGET: 'workers', API_URL: '' } })
  expect(resolvePublicBuildConfiguration(values)).toMatchObject({ target: 'workers', relativeApi: true })
  expect(resolvePublicBuildConfiguration({ ...values, DEPLOY_TARGET: 'vps', SITE_URL: 'https://site.example', API_URL: 'https://api.example' }))
    .toMatchObject({ target: 'vps', siteUrl: 'https://site.example', apiUrl: 'https://api.example', relativeApi: false })
})

it.each(['null', '[]', '7', '"scalar"'])('错误根对象明确失败：%s', raw => {
  using(file => { writeFileSync(file, raw); expect(() => readWranglerConfig(file)).toThrow() })
})

it('坏JSONC保留解析诊断，文件缺失保原Node错误', () => {
  using(file => {
    writeFileSync(file, '{ "vars":')
    expect(() => readWranglerConfig(file)).toThrow(file)
    rmSync(file)
    expect(() => readWranglerConfig(file)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })
})

it.each([{}, { vars: null }, { vars: [] }, { vars: 'bad' }, { vars: {} },
  { vars: { SITE_URL: 7 } }, { vars: { SITE_URL: 'https://site.example', API_URL: null } },
  { vars: { SITE_URL: 'https://site.example', DEPLOY_TARGET: false } }])('错误公开类型不回显配置值', configuration => {
  expect(() => publicWranglerValues(configuration)).toThrow()
})
