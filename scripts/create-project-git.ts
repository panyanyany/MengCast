import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { isPrivatePath } from './create-project-files'

export interface PreparedTemplate {
  sourceHead: string
  upstream: string
  targetHasGit: boolean
}

// Git 输出可能包含带凭据的远端地址；错误只向调用者返回业务原因。
function git(dir: string, args: string[], failure = '本地 Git 操作失败'): string {
  try {
    return execFileSync('git', ['-c', 'protocol.ext.allow=never', '-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim()
  } catch (error) {
    // 不传播可能含凭据的 stderr/argv；保留操作、退出码及本地调用堆栈。
    const result = error as { status?: number; code?: string }
    const code = result.code && /^[A-Z0-9_]+$/.test(result.code) ? result.code : undefined
    // eslint-disable-next-line preserve-caught-error -- 原始异常携带argv及stderr，可能暴露远端凭据。
    throw new Error(`${failure}（git ${args[0]}，退出码 ${result.status ?? code ?? 'unknown'}）`)
  }
}

// 只接受目录自身的普通 .git；拒绝 worktree 指针和符号链接，避免写入外部仓库。
function ownRepository(dir: string): boolean {
  const marker = resolve(dir, '.git')
  if (!existsSync(marker)) {
    // 悬空链接不能被当成普通无 Git 目录。
    try {
      lstatSync(marker)
      throw new Error('目标 .git 不安全')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  const stat = lstatSync(marker)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('仓库 .git 必须是普通目录')
  const root = git(dir, ['rev-parse', '--show-toplevel'], '必须提供非 bare 仓库根目录')
  if (realpathSync(root) !== realpathSync(dir)) throw new Error('必须提供仓库根目录')
  return true
}

// 读取指定远端；调用方精确比较地址，无法可靠判定等价时拒绝。
function remote(dir: string, name: string): string | undefined {
  const names = git(dir, ['remote']).split('\n')
  if (!names.includes(name)) return undefined
  return git(dir, ['remote', 'get-url', name], '无法读取模板远端')
}

// 准备阶段只改暂存仓库；目标历史也导入暂存仓库后再检查，失败不触碰目标。
export function prepareTemplate(sourceRoot: string, stagingDir: string, targetDir?: string): PreparedTemplate {
  sourceRoot = resolve(sourceRoot)
  stagingDir = resolve(stagingDir)
  if (!ownRepository(sourceRoot)) throw new Error('来源必须是仓库根目录')
  const sourceHead = git(sourceRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], '模板缺少已提交 HEAD')
  // 保留共同历史意味着旧提交也会进入新项目；只检查路径，不读取或输出私有内容。
  // -m 分别比较合并提交的每个父提交，覆盖仅在合并决议中新增的私有路径。
  const historyPaths = git(sourceRoot, ['log', '-m', '--format=', '--name-only', '-z', '--no-renames', sourceHead], '无法检查模板历史')
  if (historyPaths.split('\0').some(isPrivatePath)) {
    throw new Error('模板历史包含私有文件，拒绝传播；请先处理模板历史')
  }
  // 新站应跟随直接模板仓库，不能跳过模板继承其外部上游。
  const upstream = remote(sourceRoot, 'origin')
  if (!upstream) throw new Error('模板缺少 origin 远端')
  let targetHasGit = false
  if (targetDir && existsSync(targetDir)) {
    targetDir = resolve(targetDir)
    targetHasGit = ownRepository(targetDir)
    if (targetHasGit) {
      const targetUpstream = remote(targetDir, 'upstream')
      if (targetUpstream && targetUpstream !== upstream) throw new Error('目标 upstream 与模板不同')
    }
  }
  // --no-local 防止硬链接或 alternates 依赖来源；不访问模板的网络远端。
  git(sourceRoot, ['clone', '--no-local', '--no-checkout', '--single-branch', '--no-tags', '--', sourceRoot, stagingDir], '无法准备本地模板副本')
  const sourceBranch = git(sourceRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
  git(stagingDir, ['checkout', '-B', sourceBranch === 'HEAD' ? 'main' : sourceBranch, sourceHead], '无法检出模板 HEAD')
  // 单分支克隆的远端 HEAD 在移除 origin 后可能悬空，先删除符号引用本身。
  git(stagingDir, ['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'])
  git(stagingDir, ['remote', 'remove', 'origin'])
  git(stagingDir, ['remote', 'add', 'upstream', upstream])
  if (targetHasGit && targetDir) {
    const targetHead = git(targetDir, ['rev-parse', '--verify', 'HEAD^{commit}'], '目标仓库缺少已提交 HEAD')
    git(stagingDir, ['fetch', '--no-tags', '--no-write-fetch-head', '--', targetDir, targetHead], '无法校验目标历史')
    git(stagingDir, ['merge-base', sourceHead, targetHead], '目标与模板没有共同历史')
  }
  return { sourceHead, upstream, targetHasGit }
}

// 文件发布前导入模板对象；不移动目标分支、HEAD 或索引，不生成 FETCH_HEAD。
// 无 Git 目标应由文件发布器携带暂存 .git，此处不做重复初始化。
export function finalizeTargetGit(prepared: PreparedTemplate, stagingDir: string, targetDir: string): void {
  if (!prepared.targetHasGit) return
  if (!ownRepository(targetDir)) throw new Error('目标 Git 状态已改变，请重新运行')
  const existing = remote(targetDir, 'upstream')
  if (existing && existing !== prepared.upstream) throw new Error('目标 upstream 与模板不同')
  git(targetDir, ['fetch', '--no-tags', '--no-write-fetch-head', '--', resolve(stagingDir), prepared.sourceHead], '无法导入模板历史')
  if (!existing) git(targetDir, ['remote', 'add', 'upstream', prepared.upstream])
}
