import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configureSite } from './new-site-core.ts'
import { prepareTemplate, finalizeTargetGit } from './create-project-git'
import { validateTarget, scrubStage, preparePublish, publishFiles, prepareProjectEnv } from './create-project-files'

const help = `用法：pnpm create-project <域名> <品牌> [选项]
从本地已提交 HEAD 创建同级站点，保留模板历史及 upstream。
选项：--keyword --slug --keywords --logo --name --email --platform --date <值>
      --force 覆盖普通对应文件，保留 Git、私有配置及独有文件
      --help 查看帮助
中文品牌请提供 --slug；品牌原样保留，不追加 AI。`

// 在创建暂存目录前拒绝非法输入；品牌内容原样传递给共享配置器。
function parse(args: string[]) {
  if (args.length === 1 && args[0] === '--help') return undefined
  const [rawDomain, brand, ...rest] = args
  if (!rawDomain || !brand?.trim() || rawDomain.startsWith('--') || brand.startsWith('--')) throw new Error(help)
  const domain = rawDomain.toLowerCase()
  if (domain.length > 253 || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)
    || domain.split('.').some((label) => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error('域名必须是完整主机名，不含协议、路径或非法标签')
  }
  const allowed = new Set(['keyword', 'slug', 'keywords', 'logo', 'name', 'email', 'platform', 'date'])
  const values = new Map<string, string>()
  let force = false
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (flag === '--force' && !force) { force = true; continue }
    const key = flag.startsWith('--') ? flag.slice(2) : ''
    if (!allowed.has(key) || values.has(key)) throw new Error(`未知或重复参数：${flag}`)
    const value = rest[++i]
    if (!value?.trim() || value.startsWith('--')) throw new Error(`${flag} 缺少值`)
    values.set(key, value)
  }
  const configuration = { ...Object.fromEntries(values), domain, brand, keyword: values.get('keyword') ?? brand, write: true, strictResources: true }
  return { domain, force, configuration }
}

// 所有准备和路径预检完成后才发布；始终清理临时仓库。
async function main() {
  const input = parse(process.argv.slice(2))
  if (!input) { console.log(help); return }
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const target = path.resolve(source, '..', input.domain)
  validateTarget(source, target, input.force)
  const temporaryRoot = path.join(source, '.tmp/create-project')
  for (const directory of [path.join(source, '.tmp'), temporaryRoot]) {
    const info = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('临时目录必须是普通目录')
  }
  fs.mkdirSync(temporaryRoot, { recursive: true })
  const temporary = fs.mkdtempSync(path.join(temporaryRoot, 'stage-'))
  const stage = path.join(temporary, 'template')
  let publishing = false
  try {
    const prepared = prepareTemplate(source, stage, target)
    scrubStage(stage)
    const configured = await configureSite(stage, input.configuration)
    const plan = preparePublish(stage, target, prepared.targetHasGit)
    const environment = prepareProjectEnv(source, target)
    plan.envContent = environment.content
    publishing = true
    finalizeTargetGit(prepared, stage, target)
    publishFiles(stage, target, prepared.targetHasGit, plan)
    console.log(`已创建项目：${target}\n模板 HEAD：${prepared.sourceHead}\n${configured.output}`)
    // 只展示准备阶段的处理状态，不重复读取或打印密钥。
    console.log(environment.sessionSecretGenerated
      ? 'SESSION_SECRET：已生成独立随机密钥并写入 .env。'
      : 'SESSION_SECRET：保留已有字段（包括空值），请通过 pnpm run doctor 核验。')
    console.log(`下一步：cd '${target.split("'").join("'\"'\"'")}'；pnpm install；git remote add origin <站点仓库地址>（已有 origin 时跳过）。`)
    console.log('后续：绑定站点 origin（已有 origin 保留）；安装依赖；补齐双语文案、素材、定价、私有配置及云资源；运行检查和构建。')
    console.log('模板更新继续使用 git fetch upstream 和 git merge；本命令不安装依赖、提交、推送或部署。')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (publishing && input.force && !message.startsWith('覆盖失败')) {
      throw new Error(`覆盖失败，目标可能已部分更新：${message}`, { cause: error })
    }
    throw error
  } finally {
    try { fs.rmSync(temporary, { recursive: true, force: true }) } catch (error) { console.error(`临时目录清理失败，可能残留：${temporary}`, error) }
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
