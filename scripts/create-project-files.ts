import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { parseEnv } from 'node:util'

// 历史检查和发布共用私有路径定义；不把正常源码目录当作构建产物。
export function isPrivatePath(relative: string): boolean {
  return relative.split(/[\\/]/).some(name => name === '.local' || name.endsWith('.local.md')
    || ((name.startsWith('.env') || name.startsWith('.dev.vars')) && !name.endsWith('.example')))
}
// 常规构建输出只按根目录排除，避免误删 src/build 等必要源码。
function protectedPath(relative: string): boolean {
  const parts = relative.split(/[\\/]/)
  return isPrivatePath(relative) || parts.some(name => name === 'node_modules' || name.endsWith('.log'))
    || ['.tmp', 'dist', 'build', '.wrangler', '.tanstack', 'coverage', 'playwright-report', 'test-results'].includes(parts[0])
}
function stat(file: string): fs.Stats | undefined {
  try { return fs.lstatSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
// 包括不存在路径的祖先，避免通过链接把文件写到目标目录之外。
function checkAncestors(file: string): void {
  for (let current = path.resolve(file); ; current = path.dirname(current)) {
    const info = stat(current)
    if (info?.isSymbolicLink()) throw new Error(`拒绝符号链接路径：${current}`)
    if (info && !info.isDirectory()) throw new Error(`目录类型冲突：${current}`)
    if (path.dirname(current) === current) break
  }
}

/** 创建准备前检查目标；只读检查不改变已有文件。 */
export function validateTarget(sourceRoot: string, target: string, force: boolean): void {
  const source = fs.realpathSync(sourceRoot)
  const destination = path.resolve(target)
  const relative = path.relative(source, destination)
  const sourceWithinTarget = path.relative(destination, source)
  if ((!sourceWithinTarget.startsWith(`..${path.sep}`) && sourceWithinTarget !== '..' && !path.isAbsolute(sourceWithinTarget)) || !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('目标不能是模板自身或模板内部目录')
  }
  checkAncestors(destination)
  if (stat(destination) && !force) throw new Error('目标目录已存在；如需覆盖请使用 --force')
  const git = stat(path.join(destination, '.git'))
  if (git?.isSymbolicLink()) throw new Error('拒绝符号链接 .git')
}

/** 在执行站点配置前移除来源私有文件；不遍历 Git 对象。 */
export function scrubStage(stage: string): void {
  function walk(directory: string): void {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name)
      const info = fs.lstatSync(file)
      if (info.isSymbolicLink()) throw new Error(`拒绝来源符号链接：${file}`)
      if (protectedPath(path.relative(stage, file))) { fs.rmSync(file, { recursive: true, force: true }); continue }
      if (name !== '.git' && info.isDirectory()) walk(file)
      else if (!info.isFile() && !info.isDirectory()) throw new Error(`不支持的来源文件类型：${file}`)
    }
  }
  walk(stage)
}

// 仅继承主机身份，为目标独立生成密钥；不复制来源的应用配置和密钥。
export function prepareProjectEnv(source: string, target: string): { content: string | undefined; sessionSecretGenerated: boolean } {
  const read = (root: string) => {
    const file = path.join(root, '.env')
    const info = stat(file)
    if (!info) return { content: '', kind: undefined, sessionSecret: undefined }
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('.env 必须是普通文件')
    const content = fs.readFileSync(file, 'utf8')
    const values = parseEnv(content)
    const kind = values.HOST_KIND
    if (kind !== undefined && !['development-vps', 'production-vps', 'personal-computer'].includes(kind)) {
      throw new Error('HOST_KIND 必须是 development-vps、production-vps 或 personal-computer')
    }
    return { content, kind, sessionSecret: values.SESSION_SECRET }
  }
  const origin = read(source)
  const destination = read(target)
  // 已有声明属于目标主机上下文，force 也不覆盖；缺失值才从当前机器补充。
  const additions: string[] = []
  if (origin.kind && !destination.kind) additions.push(`HOST_KIND=${origin.kind}`)
  // 已有密钥即使为空也不替换；错误示范：自动替换已有值会使业务签名失效。
  const sessionSecretGenerated = destination.sessionSecret === undefined
  if (sessionSecretGenerated) additions.push(`SESSION_SECRET=${randomBytes(32).toString('hex')}`)
  const content = additions.length
    ? destination.content + (destination.content && !destination.content.endsWith('\n') ? '\n' : '') + additions.join('\n') + '\n'
    : undefined
  return { content, sessionSecretGenerated }
}

type Entry = { relative: string; directory: boolean }
export type PublishPlan = { stage: string; target: string; entries: Entry[]; removeStaging: boolean; existed: boolean; envContent?: string }

/** 完整预检全部目标路径；任何拒绝都发生在第一笔写入之前。 */
export function preparePublish(stage: string, target: string, targetHasGit: boolean): PublishPlan {
  checkAncestors(stage); checkAncestors(target)
  const entries: Entry[] = []
  function collect(directory: string, prefix = ''): void {
    for (const name of fs.readdirSync(directory).sort()) {
      const relative = path.join(prefix, name)
      if (protectedPath(relative) || (!prefix && name === '.git' && targetHasGit) || (!prefix && name === 'wrangler.staging.jsonc')) continue
      const from = path.join(stage, relative)
      const info = fs.lstatSync(from)
      if (info.isSymbolicLink()) throw new Error(`拒绝来源符号链接：${from}`)
      if (!info.isFile() && !info.isDirectory()) throw new Error(`不支持的来源文件类型：${from}`)
      const destination = path.join(target, relative)
      checkAncestors(path.dirname(destination))
      const existing = stat(destination)
      if (existing?.isSymbolicLink()) throw new Error(`拒绝目标符号链接：${destination}`)
      if (existing && existing.isDirectory() !== info.isDirectory()) throw new Error(`目标文件类型冲突：${destination}`)
      entries.push({ relative, directory: info.isDirectory() })
      if (info.isDirectory()) collect(from, relative)
    }
  }
  const git = stat(path.join(target, '.git'))
  if (git?.isSymbolicLink()) throw new Error('拒绝符号链接 .git')
  collect(stage)
  const staging = stat(path.join(target, 'wrangler.staging.jsonc'))
  if (staging && !staging.isFile()) throw new Error('预发配置类型冲突或符号链接')
  return { stage, target, entries, removeStaging: !!staging, existed: !!stat(target) }
}

/** 逐文件替换保护硬链接；覆盖失败保留已有目录，并明确说明部分写入风险。 */
export function publishFiles(stage: string, target: string, targetHasGit: boolean, prepared?: PublishPlan): void {
  const plan = prepared ?? preparePublish(stage, target, targetHasGit)
  if (plan.stage !== stage || plan.target !== target) throw new Error('发布计划与目标不一致')
  let temporary: string | undefined
  try {
    fs.mkdirSync(target, { recursive: true })
    for (const entry of plan.entries) {
      const destination = path.join(target, entry.relative)
      if (entry.directory) { fs.mkdirSync(destination, { recursive: true }); continue }
      temporary = path.join(path.dirname(destination), `.create-project-${randomUUID()}`)
      fs.copyFileSync(path.join(stage, entry.relative), temporary, fs.constants.COPYFILE_EXCL)
      fs.renameSync(temporary, destination)
      temporary = undefined
    }
    if (plan.envContent !== undefined) {
      // 与普通文件一样先写临时文件再替换，避免破坏既有私有配置的硬链接。
      temporary = path.join(target, `.create-project-${randomUUID()}`)
      fs.writeFileSync(temporary, plan.envContent, { flag: 'wx', mode: 0o600 })
      fs.renameSync(temporary, path.join(target, '.env'))
      temporary = undefined
    }
    if (plan.removeStaging) fs.unlinkSync(path.join(target, 'wrangler.staging.jsonc'))
  } catch (error) {
    // 清理失败不能盖住原始写入错误，尤其覆盖失败必须保留风险提示。
    // 错误示范：空 catch 会隐藏半成品；次生清理失败必须报告，但不能盖住主异常。
    for (const file of [temporary, ...(!plan.existed ? [target] : [])]) {
      if (!file) continue
      try { fs.rmSync(file, { recursive: file === target, force: true }) } catch (cleanupError) {
        const code = (cleanupError as NodeJS.ErrnoException).code ?? 'unknown'
        console.error(`清理失败，可能残留：${file}（${code}）`, cleanupError)
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(plan.existed ? `覆盖失败，目标可能已部分更新：${message}` : `创建失败：${message}`, { cause: error })
  }
}
