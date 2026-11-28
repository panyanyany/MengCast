import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import ts from 'typescript'

// 错误示范：直接比较 site.domain 与占位字面量，只在模板默认域名下能通过检查。
// 在编译器内替换站点域名，验证真实脚本，不修改工作区或请求外部搜索引擎。
it.each(['example.com', 'faceratingai.org'])('SEO 脚本兼容域名字面量 %s', (domain) => {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: ['node'],
  }
  const host = ts.createCompilerHost(options)
  const readFile = host.readFile.bind(host)
  const sitePath = resolve('src/config/site.ts')
  let matched = false
  host.readFile = (path) => {
    const source = readFile(path)
    if (resolve(path) !== sitePath || source === undefined) return source
    // 错误示范：依赖 example.com 原值会让已配置真实域名的站点测试失败。
    return source.replace(/(\n {2}domain: )'[^']*'/, (_, prefix) => {
      matched = true
      return `${prefix}'${domain}'`
    })
  }
  const program = ts.createProgram(['scripts/indexnow.ts', 'scripts/seo-check.ts'], options, host)
  const errors = ts.getPreEmitDiagnostics(program)
  expect(matched).toBe(true)
  expect(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCurrentDirectory: () => process.cwd(),
    getCanonicalFileName: (path) => path,
    getNewLine: () => '\n',
  })).toBe('')
}, 30_000)

// 缺值属于参数错误；错误示范：把布尔值断言成字符串会泄漏为内部 TypeError。
it('Waffo 店铺参数缺值时给出明确提示，不进入商品创建', () => {
  const result = spawnSync(process.execPath, ['scripts/waffo-setup.ts', '--store'], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('需要 --store STO_xxx')
  expect(result.stderr).not.toContain('TypeError')
})

// 隔离目录只提供同步计划的直接依赖，验证文档中的导出范围确实能独立执行。
it('同步计划不依赖支付、doctor 或站点源码即可运行真实 CLI', () => {
  mkdirSync('.tmp/ts-maintenance', { recursive: true })
  const root = mkdtempSync(resolve('.tmp/ts-maintenance/plan-'))
  try {
    for (const file of ['scripts/sync-plan.ts', 'src/build/worker-environment.ts', '.env.example']) {
      const target = resolve(root, file)
      mkdirSync(resolve(target, '..'), { recursive: true })
      cpSync(file, target)
    }
    const result = spawnSync(process.execPath, [resolve(root, 'scripts/sync-plan.ts'), '--target', 'HEAD', '--json'], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ upToDate: true, newSecrets: [], newVars: [] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
