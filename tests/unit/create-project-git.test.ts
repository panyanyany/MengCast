import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { finalizeTargetGit, prepareTemplate } from '../../scripts/create-project-git'

const roots: string[] = []
function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function fixture() {
  const base = resolve('.tmp/create-project')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(`${base}/git-`)
  roots.push(root)
  const source = `${root}/source`
  mkdirSync(source)
  git(source, 'init', '-b', 'main')
  git(source, 'config', 'user.name', 'Fixture')
  git(source, 'config', 'user.email', 'fixture@example.test')
  writeFileSync(`${source}/file.txt`, 'committed')
  git(source, 'add', '.')
  git(source, 'commit', '-m', 'fixture')
  git(source, 'remote', 'add', 'origin', 'https://example.test/template.git')
  return { root, source, stage: `${root}/stage`, target: `${root}/target` }
}
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('模板 Git 准备', () => {
  it('只取本地 HEAD，保留独立对象和 upstream，不传播脏文件', () => {
    const { root, source, stage } = fixture()
    const head = git(source, 'rev-parse', 'HEAD')
    writeFileSync(`${source}/file.txt`, 'dirty')
    writeFileSync(`${source}/private.txt`, 'secret')
    const prepared = prepareTemplate(source, stage)
    expect(prepared.sourceHead).toBe(head)
    expect(readFileSync(`${stage}/file.txt`, 'utf8')).toBe('committed')
    expect(git(stage, 'status', '--porcelain')).toBe('')
    expect(git(stage, 'remote')).toBe('upstream')
    rmSync(source, { recursive: true })
    expect(git(stage, 'show', `${head}:file.txt`)).toBe('committed')
    expect(git(stage, 'fsck', '--full')).not.toContain('missing')
    expect(root).toContain('.tmp/create-project')
  })

  it.each([false, true])('拒绝可达历史中私有文件，即使已经删除：%s', (deleted) => {
    const { source, stage } = fixture()
    writeFileSync(`${source}/.dev.vars`, 'SECRET_FIXTURE')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'private fixture')
    if (deleted) {
      git(source, 'rm', '.dev.vars')
      git(source, 'commit', '-m', 'delete private fixture')
    }
    expect(() => prepareTemplate(source, stage)).toThrow(/历史.*私有/)
    expect(() => readFileSync(`${stage}/.git/config`)).toThrow()
  })

  it('拒绝仅在合并决议中引入的私有文件', () => {
    const { source, stage } = fixture()
    git(source, 'checkout', '-b', 'feature')
    writeFileSync(`${source}/feature.txt`, 'feature')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'feature fixture')
    git(source, 'checkout', 'main')
    writeFileSync(`${source}/main.txt`, 'main')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'main fixture')
    git(source, 'merge', '--no-ff', '--no-commit', 'feature')
    writeFileSync(`${source}/.dev.vars`, 'MERGE_ONLY_FIXTURE')
    git(source, 'add', '.dev.vars')
    git(source, 'commit', '-m', 'merge resolution fixture')
    // 两个父提交均无私有路径，只有合并提交本身包含该文件。
    expect(() => git(source, 'cat-file', '-e', 'HEAD^1:.dev.vars')).toThrow()
    expect(() => git(source, 'cat-file', '-e', 'HEAD^2:.dev.vars')).toThrow()
    expect(() => prepareTemplate(source, stage)).toThrow(/历史.*私有/)
  })

  it('公开示例允许传播，不传播其他分支或标签的私有历史', () => {
    const { source, stage } = fixture()
    mkdirSync(`${source}/src/build`, { recursive: true })
    writeFileSync(`${source}/src/build/config.ts`, 'export const publicConfig = true')
    writeFileSync(`${source}/.dev.vars.example`, 'PUBLIC_EXAMPLE=')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'public example')
    git(source, 'checkout', '-b', 'private-branch')
    writeFileSync(`${source}/.dev.vars`, 'PRIVATE_BRANCH_FIXTURE')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'other branch')
    const unrelatedHead = git(source, 'rev-parse', 'HEAD')
    git(source, 'tag', 'private-tag')
    git(source, 'checkout', 'main')
    prepareTemplate(source, stage)
    expect(readFileSync(`${stage}/.dev.vars.example`, 'utf8')).toBe('PUBLIC_EXAMPLE=')
    expect(readFileSync(`${stage}/src/build/config.ts`, 'utf8')).toContain('publicConfig')
    expect(git(stage, 'tag')).toBe('')
    expect(git(stage, 'branch', '-a')).not.toContain('private-branch')
    expect(() => git(stage, 'cat-file', '-e', unrelatedHead)).toThrow()
  })

  it('新站upstream取模板origin，不继承模板外部上游且不访问网络', () => {
    const { source, stage } = fixture()
    git(source, 'remote', 'add', 'upstream', 'https://unreachable.invalid/template.git')
    const prepared = prepareTemplate(source, stage)
    expect(prepared.upstream).toBe('https://example.test/template.git')
    expect(git(stage, 'remote', 'get-url', 'upstream')).toBe(prepared.upstream)
    expect(git(stage, 'branch', '--show-current')).toBe('main')
  })

  it('只有外部upstream而没有origin时拒绝，不能跳过直接模板来源', () => {
    const { source, stage } = fixture()
    git(source, 'remote', 'remove', 'origin')
    git(source, 'remote', 'add', 'upstream', 'https://unreachable.invalid/external.git')
    expect(() => prepareTemplate(source, stage)).toThrow('模板缺少 origin 远端')
    expect(existsSync(stage)).toBe(false)
  })

  it('相关目标保持 HEAD、分支、索引和 origin，并导入新模板对象', () => {
    const { source, stage, target } = fixture()
    git(source, 'clone', '--no-local', source, target)
    git(target, 'remote', 'set-url', 'origin', 'https://example.test/site.git')
    writeFileSync(`${target}/file.txt`, 'staged')
    git(target, 'add', 'file.txt')
    const head = git(target, 'rev-parse', 'HEAD')
    const index = readFileSync(`${target}/.git/index`)
    writeFileSync(`${source}/new.txt`, 'new')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'next fixture')
    const prepared = prepareTemplate(source, stage, target)
    finalizeTargetGit(prepared, stage, target)
    expect(git(target, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(target, 'branch', '--show-current')).toBe('main')
    expect(readFileSync(`${target}/.git/index`)).toEqual(index)
    expect(git(target, 'remote', 'get-url', 'origin')).toBe('https://example.test/site.git')
    expect(git(target, 'remote', 'get-url', 'upstream')).toBe(prepared.upstream)
    expect(git(target, 'merge-base', 'HEAD', prepared.sourceHead)).toBe(head)
  })

  it('无共同历史或不同 upstream 在目标写入前拒绝', () => {
    const { source, stage, target } = fixture()
    mkdirSync(target)
    git(target, 'init')
    git(target, 'config', 'user.name', 'Fixture')
    git(target, 'config', 'user.email', 'fixture@example.test')
    git(target, 'commit', '--allow-empty', '-m', 'unrelated')
    const before = readFileSync(`${target}/.git/config`)
    expect(() => prepareTemplate(source, stage, target)).toThrow(/共同历史/)
    expect(readFileSync(`${target}/.git/config`)).toEqual(before)
    rmSync(stage, { recursive: true, force: true })
    rmSync(target, { recursive: true })
    git(source, 'clone', source, target)
    git(target, 'remote', 'add', 'upstream', 'https://example.test/other.git')
    expect(() => prepareTemplate(source, stage, target)).toThrow(/upstream/)
  })

  it('拒绝缺失远端和嵌套来源', () => {
    const { source, stage, target } = fixture()
    mkdirSync(`${source}/child`)
    expect(() => prepareTemplate(`${source}/child`, stage)).toThrow(/根目录/)
    git(source, 'remote', 'remove', 'origin')
    expect(() => prepareTemplate(source, stage)).toThrow(/远端/)
    mkdirSync(target)
  })

  it('父仓库不算目标仓库，拒绝 .git 符号链接', () => {
    const { source, stage } = fixture()
    const child = `${source}/new-site`
    mkdirSync(child)
    expect(prepareTemplate(source, stage, child).targetHasGit).toBe(false)
    rmSync(stage, { recursive: true })
    symlinkSync(`${source}/.git`, `${child}/.git`)
    expect(() => prepareTemplate(source, stage, child)).toThrow(/普通目录/)
  })
})

it('Git不可执行时保留操作与错误码，不输出远端凭据', () => {
  const { source, stage } = fixture()
  git(source, 'remote', 'set-url', 'origin', 'https://user:PRIVATE_FIXTURE@example.test/template.git')
  const original = process.env.PATH
  try {
    process.env.PATH = ''
    expect(() => prepareTemplate(source, stage)).toThrow(/git rev-parse.*ENOENT/)
    try { prepareTemplate(source, stage) } catch (error) {
      expect(String(error)).not.toContain('PRIVATE_FIXTURE')
      expect((error as Error).stack).toContain('create-project-git')
    }
  } finally { process.env.PATH = original }
})
