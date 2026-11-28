import { afterEach, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const roots: string[] = []
// 真实命令仅在隔离模板内运行；fixture 提交不涉及开发仓库。
function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function fixture() {
  mkdirSync('.tmp/create-project', { recursive: true })
  const root = mkdtempSync(resolve('.tmp/create-project/cli-'))
  roots.push(root)
  const source = resolve(root, 'template')
  mkdirSync(source)
  for (const file of ['scripts/create-project.ts', 'scripts/create-project-git.ts', 'scripts/create-project-files.ts', 'scripts/new-site-core.ts', 'scripts/site-config-edit.ts', 'src/config/site.ts', 'src/content/en.ts', 'src/content/zh.ts', 'wrangler.jsonc', 'wrangler.backend.jsonc', 'package.json']) {
    mkdirSync(resolve(source, file, '..'), { recursive: true })
    cpSync(file, resolve(source, file))
  }
  // 预发文件是待删除的测试输入，派生站点按约定没有此文件。
  writeFileSync(resolve(source, 'wrangler.staging.jsonc'), '{}\n')
  git(source, 'init', '-b', 'main')
  git(source, 'config', 'user.email', 'fixture@example.test')
  git(source, 'config', 'user.name', 'Fixture')
  git(source, 'add', '.')
  git(source, 'commit', '-m', 'Fixture template')
  git(source, 'remote', 'add', 'origin', source)
  symlinkSync(resolve('node_modules'), resolve(source, 'node_modules'))
  const target = resolve(root, 'moonhop.ai')
  // 子进程超时属于测试故障，不能被误认为命令正确拒绝了非法输入。
  const run = (...args: string[]) => {
    const result = spawnSync('pnpm', ['create-project', ...args], { cwd: source, encoding: 'utf8', timeout: 20000 })
    if (result.error) throw result.error
    return result
  }
  return { source, target, run }
}
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

it('真实 CLI 从 HEAD 创建品牌，并能合并后续模板提交', () => {
  const { source, target, run } = fixture()
  const head = git(source, 'rev-parse', 'HEAD')
  writeFileSync(resolve(source, 'dirty.txt'), 'not committed')
  writeFileSync(resolve(source, 'src/config/site.ts'), 'dirty invalid config')
  const result = run('moonhop.ai', 'Moon Hop', '--keyword', 'Moon Dance')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('origin')
  expect(git(target, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(target, 'remote', 'get-url', 'upstream')).toBe(source)
  expect(existsSync(resolve(target, 'dirty.txt'))).toBe(false)
  const config = readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')
  expect(config).toContain("brandName: 'Moon Hop'")
  expect(config).toContain("keyword: 'Moon Dance'")
  expect(readFileSync(resolve(target, 'wrangler.jsonc'), 'utf8')).toContain('"name": "moon-dance-site"')
  expect(readFileSync(resolve(target, 'wrangler.backend.jsonc'), 'utf8')).toContain('"name": "moon-dance"')
  expect(existsSync(resolve(target, 'wrangler.staging.jsonc'))).toBe(false)
  expect(readFileSync(resolve(source, 'src/config/site.ts'), 'utf8')).toBe('dirty invalid config')
  git(source, 'restore', 'src/config/site.ts')
  writeFileSync(resolve(source, 'future.txt'), 'future template update')
  git(source, 'add', 'future.txt')
  git(source, 'commit', '-m', 'Future template update')
  git(target, 'fetch', 'upstream')
  git(target, 'merge', '--ff-only', 'upstream/main')
  expect(readFileSync(resolve(target, 'future.txt'), 'utf8')).toBe('future template update')
}, 30000)
it('force 保留 HEAD、暂存区、私有文件及独有文件', () => {
  const { source, target, run } = fixture()
  expect(run('moonhop.ai', 'Moon Hop').status).toBe(0)
  git(target, 'config', 'user.email', 'fixture@example.test')
  git(target, 'config', 'user.name', 'Fixture')
  writeFileSync(resolve(target, 'extra.txt'), 'keep')
  git(target, 'add', 'extra.txt')
  writeFileSync(resolve(target, '.dev.vars'), 'PRIVATE=keep')
  writeFileSync(resolve(target, 'wrangler.staging.jsonc'), '{}')
  const head = git(target, 'rev-parse', 'HEAD')
  const index = readFileSync(resolve(target, '.git/index'))
  expect(run('moonhop.ai', 'Moon Hop').status).not.toBe(0)
  const result = run('moonhop.ai', 'Second Brand', '--force')
  expect(result.status, result.stderr).toBe(0)
  expect(git(target, 'rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(resolve(target, '.git/index'))).toEqual(index)
  expect(readFileSync(resolve(target, '.dev.vars'), 'utf8')).toBe('PRIVATE=keep')
  expect(readFileSync(resolve(target, 'extra.txt'), 'utf8')).toBe('keep')
  expect(readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')).toContain("brandName: 'Second Brand'")
  git(target, 'remote', 'set-url', 'upstream', `${source}-different`)
  const before = readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')
  expect(run('moonhop.ai', 'Rejected', '--force').stderr).toContain('upstream')
  expect(readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')).toBe(before)
}, 30000)
it('无关历史拒绝覆盖，准备失败不留半成品', () => {
  const { source, target, run } = fixture()
  mkdirSync(target)
  git(target, 'init')
  git(target, 'config', 'user.email', 'fixture@example.test')
  git(target, 'config', 'user.name', 'Fixture')
  writeFileSync(resolve(target, 'keep'), 'original')
  git(target, 'add', '.')
  git(target, 'commit', '-m', 'Unrelated')
  expect(run('moonhop.ai', 'Moon', '--force').stderr).toContain('共同历史')
  expect(readFileSync(resolve(target, 'keep'), 'utf8')).toBe('original')
  rmSync(target, { recursive: true })
  git(source, 'remote', 'remove', 'origin')
  expect(run('moonhop.ai', 'Moon').status).not.toBe(0)
  expect(existsSync(target)).toBe(false)
}, 30000)
it.each([
  { label: '缺少参数', args: [] },
  { label: '域名含协议', args: ['https://moonhop.ai', 'Moon'] },
  { label: '空域名标签', args: ['a..ai', 'Moon'] },
  { label: '未知参数', args: ['moonhop.ai', 'Moon', '--unknown'] },
  { label: '参数缺值', args: ['moonhop.ai', 'Moon', '--keyword'] },
  { label: '中文缺少 slug', args: ['moonhop.ai', '月亮'] },
  { label: '资源名非法', args: ['moonhop.ai', 'Moon', '--name', 'bad/name'] },
  { label: '资源名过长', args: ['moonhop.ai', 'Moon', '--name', 'a'.repeat(58)] },
])('$label 时命令拒绝且不写入', ({ args }) => {
  const { target, run } = fixture()
  const result = run(...args)
  expect(result.status).not.toBe(0)
  expect(existsSync(target)).toBe(false)
}, 30000)
it('帮助成功退出且不创建目标', () => {
  const { target, run } = fixture()
  expect(run('--help').status).toBe(0)
  expect(existsSync(target)).toBe(false)
}, 30000)
it('中文显式指定 slug，特殊品牌原样保留', () => {
  const { target, run } = fixture()
  const brand = "月亮\n$& 'Brand'"
  const result = run('moonhop.ai', brand, '--slug', 'moon-hop')
  expect(result.status, result.stderr).toBe(0)
  const actual = execFileSync(process.execPath, ['--input-type=module', '-e', `import { site } from ${JSON.stringify(resolve(target, 'src/config/site.ts'))}; console.log(JSON.stringify(site.brandName))`], { encoding: 'utf8' })
  expect(JSON.parse(actual)).toBe(brand)
}, 30000)

it('无 Git 目录 force 建立历史；数字品牌不添加无关限制', () => {
  const { source, target, run } = fixture()
  mkdirSync(target)
  writeFileSync(resolve(target, 'extra'), 'keep')
  const result = run('moonhop.ai', '2026 Dance', '--force')
  expect(result.status, result.stderr).toBe(0)
  expect(git(target, 'rev-parse', 'HEAD')).toBe(git(source, 'rev-parse', 'HEAD'))
  expect(readFileSync(resolve(target, 'extra'), 'utf8')).toBe('keep')
}, 30000)
it('已提交损坏模板配置准备失败时目标不变', () => {
  const { source, target, run } = fixture()
  writeFileSync(resolve(source, 'src/config/site.ts'), 'invalid config')
  git(source, 'add', '.')
  git(source, 'commit', '-m', 'Broken template')
  expect(run('moonhop.ai', 'Moon').status).not.toBe(0)
  expect(existsSync(target)).toBe(false)
}, 30000)

it('拒绝通过来源临时目录链接向外写入', () => {
  const { source, target, run } = fixture()
  const outside = resolve(source, '..', 'outside')
  mkdirSync(outside)
  writeFileSync(resolve(outside, 'sentinel'), 'keep')
  symlinkSync(outside, resolve(source, '.tmp'))
  expect(run('moonhop.ai', 'Moon').stderr).toContain('临时目录')
  expect(existsSync(target)).toBe(false)
  expect(readFileSync(resolve(outside, 'sentinel'), 'utf8')).toBe('keep')
}, 30000)

it('真实CLI只继承未提交的主机身份，force保留已有私有值', () => {
  const { source, target, run } = fixture()
  writeFileSync(resolve(source, '.env'), 'HOST_KIND=development-vps\nPRIVATE_SOURCE=not-copied\n')
  const created = run('moonhop.ai', 'Moon Hop')
  expect(created.status).toBe(0)
  expect(created.stdout).toContain('SESSION_SECRET：已生成独立随机密钥')
  const secret = readFileSync(resolve(target, '.env'), 'utf8').match(/SESSION_SECRET=([a-f0-9]{64})/)?.[1]
  expect(secret).toBeDefined()
  expect(created.stdout + created.stderr).not.toContain(secret)
  expect(readFileSync(resolve(target, '.env'), 'utf8')).toMatch(/^HOST_KIND=development-vps\nSESSION_SECRET=[a-f0-9]{64}\n$/)
  writeFileSync(resolve(target, '.env'), 'HOST_KIND=personal-computer\nPRIVATE_TARGET=keep\nSESSION_SECRET=keep-existing\n')
  const overwritten = run('moonhop.ai', 'Moon Hop', '--force')
  expect(overwritten.status).toBe(0)
  expect(overwritten.stdout).toContain('SESSION_SECRET：保留已有字段')
  expect(overwritten.stdout + overwritten.stderr).not.toContain('keep-existing')
  expect(readFileSync(resolve(target, '.env'), 'utf8')).toBe('HOST_KIND=personal-computer\nPRIVATE_TARGET=keep\nSESSION_SECRET=keep-existing\n')
  const before = readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')
  writeFileSync(resolve(source, '.env'), 'HOST_KIND=invalid\nPRIVATE_SOURCE=not-copied\n')
  const rejected = run('moonhop.ai', 'Rejected', '--force')
  expect(rejected.status).not.toBe(0)
  expect(rejected.stderr).toContain('HOST_KIND')
  expect(rejected.stderr).not.toContain('not-copied')
  expect(readFileSync(resolve(target, 'src/config/site.ts'), 'utf8')).toBe(before)
}, 30000)
