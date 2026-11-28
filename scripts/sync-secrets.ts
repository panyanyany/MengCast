#!/usr/bin/env node
import type { WranglerConfig } from './doctor.ts'
export type WranglerResult = { ok: boolean; output: string }
export type SecretPlan = {
  errors: string[]
  add: string[]
  update: string[]
  kept: string[]
  remoteOnly: string[]
  missing: string[]
  payload: Record<string, string>
}
// 把本地密钥文件同步到 Worker 的 secrets。默认只出计划：列名字和差异，不打印任何值；加 --apply 才写入，
// 值经 stdin 交给 `wrangler secret bulk`，不落临时文件。
// 已存在的 secret 默认不覆盖（换 SESSION_SECRET 会让所有登录和已签名的图片地址失效），要覆盖加 --overwrite。
// 远端多出来的 secret 只列出，不删除。
//
//   node scripts/sync-secrets.ts                                    # 读 .env，对比 wrangler.backend.jsonc 的 Worker
//   node scripts/sync-secrets.ts --apply                            # 写入远端还没有的 secret
//   node scripts/sync-secrets.ts --apply --overwrite                # 已存在的也覆盖
//   node scripts/sync-secrets.ts -c wrangler.staging.jsonc --file .env
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sellingPlans, site } from '../src/config/site.ts'
import { checkConfig, isWeakSessionSecret } from '../src/server/config-health.ts'
import { configBindings, parseSecretNames, readWranglerConfig } from './doctor.ts'

const EXAMPLE_FILE = fileURLToPath(new URL('../.env.example', import.meta.url))
const WRANGLER_BIN = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))

// 与 Node 运行入口共用解析语义；保留旧导出供同步计划和测试使用。
export { parseEnvironmentFile as parseDotenv } from '../src/build/environment-file.ts'
import { parseEnvironmentFile as parseDotenv } from '../src/build/environment-file.ts'

export { exampleSecrets } from '../src/build/worker-environment.ts'
import { exampleSecrets, nativeHostOnlyFields } from '../src/build/worker-environment.ts'

// remoteNames：远端已有的 secret 名字，null = 读不到
export function planSecrets({ entries, example, remoteNames, config, overwrite = false, siteDomain = site.domain, packageIds = site.packages.map((p) => p.id), planIds = sellingPlans.map((p) => p.id) }: {
  entries: [string, string][]
  example: string
  remoteNames: string[] | null
  config: WranglerConfig
  overwrite?: boolean
  siteDomain?: string
  packageIds?: string[]
  planIds?: string[]
}): SecretPlan {
  const vars = config.vars ?? {}
  const known = exampleSecrets(example, vars)
  const errors = []
  const values: Record<string, string> = {}
  const seen = new Set()
  for (const [name, value] of entries) {
    if (seen.has(name)) {
      errors.push(`${name} 重复出现`)
      continue
    }
    seen.add(name)
    if (name in vars || name === 'HOST_KIND') continue
    // 混合配置文件里的主机参数和VPS凭据不属于Worker密钥，直接跳过。
    else if (nativeHostOnlyFields.includes(name)) continue
    else if (!known.has(name)) errors.push(`${name} 不在 .env.example 里：拼错了，或新增密钥时没有登记`)
    else if (!value.trim()) continue
    else if (known.get(name) && value.trim() === known.get(name)) errors.push(`${name} 仍是 .env.example 里的占位值`)
    else if (name === 'SESSION_SECRET' && isWeakSessionSecret(value.trim())) errors.push('SESSION_SECRET 短于 32 个字符：用 openssl rand -hex 32 生成')
    else values[name] = value
  }

  const remote = remoteNames ?? []
  const names = Object.keys(values)
  const existing = names.filter((name) => remote.includes(name))
  const add = names.filter((name) => !remote.includes(name))
  const update = overwrite ? existing : []
  // 同步后仍缺的必填密钥：按 vars 选的服务商算，规则与 doctor 相同
  const after = new Set([...remote, ...names])
  const missing = checkConfig({
    vars,
    secrets: Object.fromEntries([...after].map((name) => [name, true])),
    bindings: configBindings(config),
    packageIds,
    planIds,
    siteDomain,
  })
    .filter((issue) => issue.level === 'error' && known.has(issue.key))
    .map((issue) => issue.message)
  return {
    errors,
    add,
    update,
    kept: overwrite ? [] : existing,
    remoteOnly: remote.filter((name) => !seen.has(name)),
    missing,
    payload: Object.fromEntries([...add, ...update].map((name) => [name, values[name]])),
  }
}

// 万一 wrangler 的输出里带出了值，替换掉再打印
export function redact(output: string, values: string[]): string {
  return values.filter((v) => v.length >= 4).reduce((text, value) => text.split(value).join('***'), output)
}

function runWrangler(args: string[], input?: string) {
  const result = spawnSync(process.execPath, [WRANGLER_BIN, ...args], { encoding: 'utf8', input })
  return { ok: result.status === 0, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` }
}

const isGitIgnored = (file: string) => spawnSync('git', ['check-ignore', '-q', file]).status === 0

// 返回退出码。deps 供测试替换 wrangler 和 git
export function main(args: string[], { wrangler = runWrangler, gitIgnored = isGitIgnored, log = console.log }: {
    wrangler?: (args: string[], input?: string) => WranglerResult
    gitIgnored?: (file: string) => boolean
    log?: (line: string) => void
  } = {}): number {
  const arg = (...names: string[]) => {
    const index = args.findIndex((a) => names.includes(a))
    return index >= 0 ? args[index + 1] : undefined
  }
  const configFile = arg('-c', '--config') ?? 'wrangler.backend.jsonc'
  const file = arg('--file') ?? '.env'
  const apply = args.includes('--apply')
  const overwrite = args.includes('--overwrite')
  const fail = (message: string) => (log(`✗ ${message}`), 1)

  if (!existsSync(file)) return fail(`找不到 ${file}：从 .env.example 复制一份，填上线用的值`)
  if (!gitIgnored(file)) return fail(`${file} 没有被 .gitignore 忽略，可能被提交进仓库；请使用被忽略的 .env 或私有文件路径`)

  const config = readWranglerConfig(configFile) as WranglerConfig
  const parsed = parseDotenv(readFileSync(file, 'utf8'))
  const list = wrangler(['secret', 'list', '--format', 'json', '-c', configFile])
  const remoteNames = list.ok ? parseSecretNames(list.output) : null
  const plan = planSecrets({ entries: parsed.entries, example: readFileSync(EXAMPLE_FILE, 'utf8'), remoteNames, config, overwrite })
  const errors = [...parsed.errors, ...plan.errors]

  log(`同步密钥：${file} → Worker ${config.name}（${configFile}，APP_ENV=${config.vars?.APP_ENV ?? '(空)'}）`)
  log(remoteNames ? `远端已有 ${remoteNames.length} 个 secret` : '读不到远端 secret 列表：未登录 wrangler，或 Worker 还不存在')
  const section = (title: string, items: string[]) => items.length && log(`\n${title}（${items.length}）：\n${items.map((i) => `  ${i}`).join('\n')}`)
  section('新增', plan.add)
  section('覆盖', plan.update)
  section('已存在，不覆盖（要覆盖加 --overwrite）', plan.kept)
  section('只在远端，不会删除', plan.remoteOnly)
  section('同步后仍缺（doctor 会拦下部署）', plan.missing)
  section('✗ 文件有错误，不会写入', errors)
  if (errors.length) return 1

  const count = Object.keys(plan.payload).length
  if (!apply) return log(`\n只出了计划，没有写入。确认后加 --apply 写入 ${count} 个。`), 0
  if (remoteNames === null && !overwrite) return fail('读不到远端 secret，无法确认不会覆盖已有的值；确认要写入（例如 Worker 还不存在）时加 --overwrite')
  if (!count) return log('\n没有需要写入的 secret。'), 0
  const result = wrangler(['secret', 'bulk', '-c', configFile], JSON.stringify(plan.payload))
  log(redact(result.output, Object.values(plan.payload)).trim())
  return result.ok ? 0 : fail('wrangler secret bulk 失败，见上面的输出')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
