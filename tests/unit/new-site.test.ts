import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

import { site } from '../../src/config/site.ts'

const defaultStyleId = site.styles[0].id
const fixtures: string[] = []
// 在隔离目录验证配置写入，避免修改模板或真实站点。
function fixture() {
  mkdirSync('.tmp/create-project', { recursive: true })
  const dir = mkdtempSync(resolve('.tmp/create-project/site-'))
  fixtures.push(dir)
  for (const file of ['src/config/site.ts', 'src/content/en.ts', 'src/content/zh.ts', 'wrangler.jsonc', 'wrangler.backend.jsonc', 'package.json']) {
    mkdirSync(resolve(dir, file, '..'), { recursive: true })
    cpSync(file, resolve(dir, file))
  }
  // 预发文件是待删除的测试输入，派生站点按约定没有此文件。
  writeFileSync(resolve(dir, 'wrangler.staging.jsonc'), '{}\n')
  return dir
}
function configure(dir: string, args: string[]) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `import { configureSite, legacyOptions } from ${JSON.stringify(resolve('scripts/new-site-core.ts'))}; console.log((await configureSite(${JSON.stringify(dir)}, legacyOptions(${JSON.stringify(args)}))).output)`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
afterEach(() => fixtures.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))
describe('站点配置复用', () => {
  it('新站清空来源站的 Google tag ID', () => {
    const dir = fixture()
    const file = resolve(dir, 'src/config/site.ts')
    writeFileSync(file, readFileSync(file, 'utf8').replace("googleTagId: ''", "googleTagId: 'GTM-SOURCE123'"))
    configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])
    expect(readFileSync(file, 'utf8')).toContain("googleTagId: ''")
  })

  it('预览不写入；显式品牌原样保留，关键词可独立覆盖', () => {
    const dir = fixture()
    const before = readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')
    const args = ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop Dance', '--brand', "Moon $& $$ Hop's"]
    expect(configure(dir, args)).toContain('仅预览')
    expect(readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')).toBe(before)
    configure(dir, [...args, '--write'])
    const source = readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')
    expect(source).toContain("brandName: 'Moon $& $$ Hop\\'s'")
    expect(source).toContain("keyword: 'Moon Hop Dance'")
  })
  it('同步双语默认风格键，保留其他风格和所有文案', () => {
    const dir = fixture()
    const before = new Map<string, string>()
    for (const locale of ['en', 'zh']) {
      const file = `src/content/${locale}.ts`
      const source = readFileSync(resolve(dir, file), 'utf8').replace(`    '${defaultStyleId}':`, `    'other-v1': { name: '${defaultStyleId}', tagline: 'unchanged' },\n    '${defaultStyleId}':`)
      writeFileSync(resolve(dir, file), source)
      before.set(file, source)
    }
    configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])
    for (const [file, source] of before) {
      expect(readFileSync(resolve(dir, file), 'utf8')).toBe(source.replace(`    '${defaultStyleId}':`, "    'moon-hop-v1':"))
    }
  })
  it('任一语言缺少默认风格键时，其他语言与配置都不写入', () => {
    const dir = fixture()
    const zh = resolve(dir, 'src/content/zh.ts')
    writeFileSync(zh, readFileSync(zh, 'utf8').replace(`'${defaultStyleId}':`, "'missing-v1':"))
    const files = ['src/config/site.ts', 'src/content/en.ts', 'src/content/zh.ts', 'wrangler.jsonc', 'wrangler.backend.jsonc', 'package.json']
    const before = files.map((file) => readFileSync(resolve(dir, file), 'utf8'))
    expect(() => configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])).toThrow()
    expect(files.map((file) => readFileSync(resolve(dir, file), 'utf8'))).toEqual(before)
  })
  it('品牌换行仍生成有效配置且原样保留', () => {
    const dir = fixture()
    const brand = 'Moon\nHop\rNext\u2028Line\u2029End'
    configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--brand', brand, '--write'])
    const actual = execFileSync(process.execPath, ['--input-type=module', '-e', `import { site } from ${JSON.stringify(resolve(dir, 'src/config/site.ts'))}; console.log(JSON.stringify(site.brandName))`], { encoding: 'utf8' })
    expect(JSON.parse(actual)).toBe(brand)
  })
  it('待办文案读取失败时不写入配置', () => {
    const dir = fixture()
    const before = readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')
    rmSync(resolve(dir, 'src/content/zh.ts'))
    expect(() => configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])).toThrow()
    expect(readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')).toBe(before)
  })
  it('非法域名和中文缺少 slug 时拒绝且不写入', () => {
    const dir = fixture()
    const before = readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')
    expect(() => configure(dir, ['--domain', 'invalid', '--keyword', 'Moon'])).toThrow()
    expect(() => configure(dir, ['--domain', 'moonhop.ai', '--keyword', '月亮'])).toThrow()
    expect(readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')).toBe(before)
  })
  it('旧 CLI 仍默认预览，并保留 AI 品牌默认值', () => {
    const dir = fixture()
    const cli = resolve('scripts/new-site.ts')
    const args = [cli, '--keyword', 'Moon Hop', '--domain', 'moonhop.ai']
    expect(execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8' })).toContain('仅预览')
    execFileSync(process.execPath, [...args, '--write'], { cwd: dir })
    expect(readFileSync(resolve(dir, 'src/config/site.ts'), 'utf8')).toContain("brandName: 'Moon Hop AI'")
  })
  it('读取目标配置，模板不匹配时报错且不写入其他文件', () => {
    const dir = fixture()
    const file = resolve(dir, 'src/config/site.ts')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/trendPlatform: '[^']*'/, "trendPlatform: 'Target Platform'"))
    configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])
    expect(readFileSync(file, 'utf8')).toContain("trendPlatform: 'Target Platform'")
    const pkg = readFileSync(resolve(dir, 'package.json'), 'utf8')
    writeFileSync(file, readFileSync(file, 'utf8').replace('  logoMark:', '  wrongLogo:'))
    expect(() => configure(dir, ['--domain', 'other.ai', '--keyword', 'Other', '--write'])).toThrow()
    expect(readFileSync(resolve(dir, 'package.json'), 'utf8')).toBe(pkg)
  })
})

// 错误示范：配置排版变化不能让旧站资源 ID 静默保留。
it('资源重置不受换行和顺序影响，无关变量与注释保持原样', () => {
  const dir = fixture()
  const wr = resolve(dir, 'wrangler.backend.jsonc')
  const text = readFileSync(wr, 'utf8')
    .replace('"binding": "KV", "id": "00000000000000000000000000000000"', '"id": "11111111111111111111111111111111",\n "binding": "KV"')
    .replace('"vars": {', '"reviewOnly": { "namespace_id": "999999" },\n "vars": {\n "UNRELATED": "video-template-keep",')
  writeFileSync(wr, text)
  const siteFile = resolve(dir, 'src/config/site.ts')
  writeFileSync(siteFile, readFileSync(siteFile, 'utf8').replace('  ],\n\n  // 全站共用', "    { id: 'other-v1', sources: { short: 'neon-shuffle-v1-keep.mp4' } },\n  ],\n\n  // 全站共用") + '\n// 保留 neon-shuffle-v1 文案\n')
  configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])
  const result = readFileSync(wr, 'utf8')
  expect(result).not.toContain('11111111111111111111111111111111')
  expect(result).toContain('"UNRELATED": "video-template-keep"')
  expect(result).toContain('"namespace_id": "999999"')
  expect(readFileSync(siteFile, 'utf8')).toContain('// 保留 neon-shuffle-v1 文案')
  expect(readFileSync(siteFile, 'utf8')).toContain("short: 'neon-shuffle-v1-keep.mp4'")
})
it.each(['missing', 'duplicate'])('KV绑定%s时拒绝且所有文件不写入', (kind) => {
  const dir = fixture()
  const wr = resolve(dir, 'wrangler.backend.jsonc')
  const text = readFileSync(wr, 'utf8')
  writeFileSync(wr, kind === 'missing' ? text.replace('"binding": "KV"', '"binding": "OTHER"') : text.replace('"kv_namespaces": [', '"kv_namespaces": [{ "binding": "KV", "id": "other" },'))
  const files = ['src/config/site.ts', 'src/content/en.ts', 'src/content/zh.ts', 'wrangler.jsonc', 'wrangler.backend.jsonc', 'package.json']
  const before = files.map(file => readFileSync(resolve(dir, file), 'utf8'))
  expect(() => configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])).toThrow()
  expect(files.map(file => readFileSync(resolve(dir, file), 'utf8'))).toEqual(before)
})


it('新站静态Worker与原后端资源名分离', () => {
  const dir = fixture()
  configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])
  expect(readFileSync(resolve(dir, 'wrangler.jsonc'), 'utf8')).toContain('"name": "moon-hop-site"')
  const backend = readFileSync(resolve(dir, 'wrangler.backend.jsonc'), 'utf8')
  expect(backend).toContain('"name": "moon-hop"')
  expect(backend).toContain('"database_name": "moon-hop"')
})

it('静态配置缺少名称时拒绝，保留后端、品牌及双语文案', () => {
  const dir = fixture()
  const root = resolve(dir, 'wrangler.jsonc')
  writeFileSync(root, readFileSync(root, 'utf8').replace('"name":', '"wrongName":'))
  const files = ['src/config/site.ts', 'src/content/en.ts', 'src/content/zh.ts', 'wrangler.jsonc', 'wrangler.backend.jsonc', 'package.json']
  const before = files.map(file => readFileSync(resolve(dir, file), 'utf8'))
  expect(() => configure(dir, ['--domain', 'moonhop.ai', '--keyword', 'Moon Hop', '--write'])).toThrow()
  expect(files.map(file => readFileSync(resolve(dir, file), 'utf8'))).toEqual(before)
})
