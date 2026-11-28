import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'
import { isPrivatePath, publishFiles, scrubStage, validateTarget, prepareProjectEnv } from '../../scripts/create-project-files'

const roots: string[] = []
function fixture() {
  fs.mkdirSync('.tmp/create-project', { recursive: true })
  const root = fs.mkdtempSync(path.resolve('.tmp/create-project/files-'))
  roots.push(root)
  const source = path.join(root, 'source'); const stage = path.join(root, 'stage'); const target = path.join(root, 'target')
  fs.mkdirSync(source); fs.mkdirSync(stage)
  return { source, stage, target }
}
function put(root: string, file: string, value = file) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), value)
}
afterEach(() => { vi.restoreAllMocks(); roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })); roots.length = 0 })
it('过滤来源私有文件和工件，保留示例与 Git', () => {
  const { stage } = fixture()
  for (const name of ['.dev.vars', '.env', 'notes.local.md', 'runtime.log', '.local/a', '.tmp/a', 'node_modules/a', 'dist/a', '.wrangler/a', '.git/config', '.env.example', '.dev.vars.example', 'src/a']) put(stage, name)
  scrubStage(stage)
  expect(fs.readdirSync(stage).sort()).toEqual(['.dev.vars.example', '.env.example', '.git', 'src'])
})
it('覆盖普通文件，保留独有、私有和 Git，删除预发配置', () => {
  const { source, stage, target } = fixture(); fs.mkdirSync(target)
  for (const name of ['a', '.dev.vars', '.git/config', '.local/sentinel', 'node_modules/sentinel', 'notes.local.md', 'runtime.log', 'wrangler.staging.jsonc']) put(stage, name, 'new')
  for (const name of ['a', '.dev.vars', '.git/config', '.local/sentinel', 'node_modules/sentinel', 'notes.local.md', 'runtime.log', 'extra', 'wrangler.staging.jsonc']) put(target, name, 'old')
  validateTarget(source, target, true); scrubStage(stage); publishFiles(stage, target, true)
  expect(fs.readFileSync(path.join(target, 'a'), 'utf8')).toBe('new')
  for (const name of ['.dev.vars', '.git/config', '.local/sentinel', 'node_modules/sentinel', 'notes.local.md', 'runtime.log', 'extra']) expect(fs.readFileSync(path.join(target, name), 'utf8')).toBe('old')
  expect(fs.existsSync(path.join(target, 'wrangler.staging.jsonc'))).toBe(false)
})
it('写入前拒绝符号链接与文件目录冲突', () => {
  const { stage, target } = fixture(); fs.mkdirSync(target); put(stage, 'a', 'new'); put(stage, 'z/b')
  put(target, 'a', 'old'); fs.symlinkSync('/missing', path.join(target, 'z'))
  expect(() => publishFiles(stage, target, true)).toThrow(/链接/)
  expect(fs.readFileSync(path.join(target, 'a'), 'utf8')).toBe('old')
  fs.unlinkSync(path.join(target, 'z')); put(target, 'z')
  expect(() => publishFiles(stage, target, true)).toThrow(/类型/)
})
it('拒绝来源链接、已有目录和来源内目标', () => {
  const { source, stage, target } = fixture(); fs.mkdirSync(target)
  expect(() => validateTarget(source, target, false)).toThrow()
  expect(() => validateTarget(source, path.join(source, 'child'), true)).toThrow()
  fs.symlinkSync('/missing', path.join(stage, 'link'))
  expect(() => scrubStage(stage)).toThrow(/链接/)
})
it('原子替换文件不修改硬链接外部内容', () => {
  const { stage, target } = fixture(); fs.mkdirSync(target); put(stage, 'a', 'new'); put(target, 'outside', 'old')
  fs.linkSync(path.join(target, 'outside'), path.join(target, 'a'))
  publishFiles(stage, target, true)
  expect(fs.readFileSync(path.join(target, 'outside'), 'utf8')).toBe('old')
})
it('真实文件系统写入边界失败，新建清理且覆盖报告部分更新', () => {
  const { stage, target } = fixture(); put(stage, 'a'); put(stage, 'b')
  const original = fs.renameSync
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to).endsWith('/b')) throw new Error('disk failure')
    original(from, to)
  })
  expect(() => publishFiles(stage, target, false)).toThrow(/disk failure/)
  expect(fs.existsSync(target)).toBe(false)
  fs.mkdirSync(target); put(target, 'existing')
  expect(() => publishFiles(stage, target, false)).toThrow(/可能已部分更新/)
  expect(fs.existsSync(path.join(target, 'existing'))).toBe(true)
})

it('无 Git 的目录接收模板历史且 .git 链接在写入前拒绝', () => {
  const { stage, target } = fixture(); put(stage, '.git/config', 'template'); put(stage, 'a')
  publishFiles(stage, target, false)
  expect(fs.readFileSync(path.join(target, '.git/config'), 'utf8')).toBe('template')
  fs.rmSync(path.join(target, '.git'), { recursive: true }); fs.symlinkSync('/missing', path.join(target, '.git'))
  expect(() => publishFiles(stage, target, true)).toThrow(/链接/)
})

it('保留嵌套源码 build 目录，只过滤根目录构建产物', () => {
  const { stage, target } = fixture()
  put(stage, 'src/build/urls.ts', 'required source')
  put(stage, 'src/dist/parser.ts', 'source module')
  put(stage, 'build/output.js'); put(stage, 'dist/output.js')
  scrubStage(stage); publishFiles(stage, target, false)
  expect(fs.readFileSync(path.join(target, 'src/build/urls.ts'), 'utf8')).toBe('required source')
  expect(fs.existsSync(path.join(target, 'src/dist/parser.ts'))).toBe(true)
  expect(fs.existsSync(path.join(target, 'build'))).toBe(false)
  expect(fs.existsSync(path.join(target, 'dist'))).toBe(false)
})
it('历史私有路径检查独立于构建产物过滤', () => {
  for (const name of ['.env', 'config/.env.production', 'x/.dev.vars', 'x/.local/notes.md', 'notes.local.md']) expect(isPrivatePath(name)).toBe(true)
  for (const name of ['.env.example', 'config/.dev.vars.example', 'src/build/urls.ts', 'build/output.js', 'runtime.log']) expect(isPrivatePath(name)).toBe(false)
})

it('写入及清理同时失败，保留主异常并报告残留路径', () => {
  const { stage, target } = fixture(); put(stage, 'a')
  const original = fs.rmSync
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('primary write failure') })
  vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (String(file) === target) throw Object.assign(new Error('cleanup failure'), { code: 'EACCES' })
    return original(file, options)
  })
  const output = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(() => publishFiles(stage, target, false)).toThrow(/primary write failure/)
  expect(fs.existsSync(target)).toBe(true)
  expect(output).toHaveBeenCalledWith(expect.stringContaining(target), expect.objectContaining({ code: 'EACCES' }))
})

it('只继承HOST_KIND，保留目标密钥及已有主机声明', () => {
  const { source, target, stage } = fixture(); fs.mkdirSync(target)
  put(source, '.env', 'HOST_KIND="development-vps"\nPRIVATE_SOURCE=not-copied\n')
  put(target, '.env', 'PRIVATE_TARGET=keep')
  const prepared = prepareProjectEnv(source, target)
  expect(prepared.sessionSecretGenerated).toBe(true)
  const content = prepared.content
  expect(parseEnv(content!)).toEqual({ PRIVATE_TARGET: 'keep', HOST_KIND: 'development-vps', SESSION_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/) })
  const plan = { stage, target, entries: [], removeStaging: false, existed: true, envContent: content }
  publishFiles(stage, target, false, plan)
  expect(fs.readFileSync(path.join(target, '.env'), 'utf8')).toBe(content)
  expect(fs.statSync(path.join(target, '.env')).mode & 0o777).toBe(0o600)
  expect(prepareProjectEnv(source, target)).toEqual({ content: undefined, sessionSecretGenerated: false })
  put(target, '.env', 'HOST_KIND=personal-computer\nPRIVATE_TARGET=keep\nSESSION_SECRET=existing-secret\n')
  expect(prepareProjectEnv(source, target)).toEqual({ content: undefined, sessionSecretGenerated: false })
})
it('缺少HOST_KIND时不猜测，非法值和环境文件链接在发布前拒绝', () => {
  const { source, target } = fixture()
  const first = parseEnv(prepareProjectEnv(source, target).content!)
  expect(first).toEqual({ SESSION_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/) })
  put(source, '.env', 'SECRET=not-copied\nSESSION_SECRET=source-secret\n')
  const second = parseEnv(prepareProjectEnv(source, target).content!)
  expect(second).toEqual({ SESSION_SECRET: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(first.SESSION_SECRET).not.toBe(second.SESSION_SECRET)
  put(source, '.env', 'HOST_KIND=invalid\n')
  expect(() => prepareProjectEnv(source, target)).toThrow(/HOST_KIND/)
  fs.unlinkSync(path.join(source, '.env'))
  fs.symlinkSync('/missing', path.join(source, '.env'))
  expect(() => prepareProjectEnv(source, target)).toThrow(/普通文件/)
})

it('保留已有空会话密钥，补主机身份时也不轮换密钥', () => {
  const { source, target } = fixture(); fs.mkdirSync(target)
  put(target, '.env', 'SESSION_SECRET=\n')
  expect(prepareProjectEnv(source, target)).toEqual({ content: undefined, sessionSecretGenerated: false })
  put(source, '.env', 'HOST_KIND=development-vps\nSESSION_SECRET=source-secret\n')
  expect(prepareProjectEnv(source, target)).toEqual({ content: 'SESSION_SECRET=\nHOST_KIND=development-vps\n', sessionSecretGenerated: false })
})
