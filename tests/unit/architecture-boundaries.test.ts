import { builtinModules } from 'node:module'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = process.cwd()
const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, '')))
const connections = new Set(['Env', 'D1Database', 'D1PreparedStatement', 'D1Result', 'R2Bucket', 'R2Object', 'R2ObjectBody', 'KVNamespace', 'ExecutionContext', 'MessageBatch', 'RateLimit'])

// 类型导入同样属于依赖：不能因打包器擦除类型就让浏览器耦合数据库或宿主。
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : /\.tsx?$/.test(path) ? [path] : []
  })
}

function localModule(file: string, name: string): string | undefined {
  const target = name.startsWith('#/') ? resolve(root, 'src', name.slice(2))
    : name.startsWith('.') ? resolve(dirname(file), name) : undefined
  if (!target) return undefined
  return [target, target + '.ts', target + '.tsx', resolve(target, 'index.ts'), resolve(target, 'index.tsx')]
    .find(path => /\.tsx?$/.test(path) && existsSync(path))
}

// 跟踪全部本仓库导入与再导出；第三方框架由其公开契约隔离，连接SDK明确禁止。
function connectionDependencies(entries: readonly string[]): string[] {
  const queue = [...entries]
  const visited = new Set<string>(), violations = new Set<string>()
  while (queue.length) {
    const file = queue.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    const text = readFileSync(file, 'utf8'), source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const display = file.slice(root.length + 1)
    function visit(node: ts.Node) {
      if (ts.isTypeReferenceNode(node)) {
        const name = node.typeName.getText(source)
        if (connections.has(name) || name.startsWith('NodeJS.')) violations.add(`${display}: ${name}`)
      }
      const module = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined
      if (module && ts.isStringLiteral(module)) {
        const name = module.text, target = localModule(file, name)
        if (target) queue.push(target)
        else if (builtins.has(name.replace(/^node:/, '')) || /^(?:node:|cloudflare:|pg$|ioredis$|bullmq$|@aws-sdk\/|@cloudflare\/)/.test(name)) {
          violations.add(`${display}: ${name}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return [...violations].sort()
}

it('浏览器传递依赖包括类型导入，不携带Cloudflare或Node连接类型及SDK', () => {
  const roots = ['lib', 'components', 'routes', 'shared'].flatMap(path => sourceFiles(resolve(root, 'src', path)))
  roots.push(resolve(root, 'src/router.tsx'))
  expect(connectionDependencies(roots)).toEqual([])
})

// 领域模型和公共能力可被两种宿主独立使用，不经兼容入口引入Worker类型。
it('领域行和能力合同的传递类型不依赖平台连接', () => {
  expect(connectionDependencies([
    'src/server/domain/rows.ts',
    'src/server/platform/contracts.ts',
    'src/server/domain/ledger.ts',
    'src/server/payments/fulfillment-store.ts',
    'src/server/order-payment-helpers.ts',
    'src/server/orders.ts',
  ].map(path => resolve(root, path)))).toEqual([])
})

// 账户和查询合同供双宿主共用，包含类型导入的传递依赖也必须中性。
it('账户和查询能力合同不携带平台连接', () => {
  expect(connectionDependencies([
    'src/server/accounts/signup-store.ts',
    'src/server/accounts/session-store.ts',
    'src/server/accounts/session-request.ts',
    'src/server/accounts/deletion-store.ts',
    'src/server/billing-query-store.ts',
    'src/server/notification-query-store.ts',
    'src/server/admin-order-query-store.ts',
    'src/server/admin-report-query-store.ts',
    'src/server/admin-user-query-store.ts',
    'src/server/admin-generation-query-store.ts',
    'src/server/admin-takedown-query-store.ts',
    'src/server/subscription-account-store.ts',
    'src/server/media-cleanup-store.ts',
    'src/server/redeem-store.ts',
    'src/server/admin-credit-store.ts',
    'src/server/reconcile-store.ts',
    'src/server/reconcile.ts',
  ].map(path => resolve(root, path)))).toEqual([])
})

// 注册和会话服务不得通过默认装配重新引入平台连接。
it('认证公共服务及依赖合同不携带平台连接', () => {
  expect(connectionDependencies([
    'src/server/auth.ts',
    'src/server/auth-dependencies.ts',
  ].map(path => resolve(root, path)))).toEqual([])
})

// 共用HTTP入口只看会话身份与协议配置，不要求具体宿主绑定。
it('HTTP应用及安全边界不携带平台连接', () => {
  expect(connectionDependencies([
    ...['http-application.ts', 'http.ts', 'media.ts', 'admin.ts', 'seo.ts'].map(path => resolve(root, 'src/server', path)),
    ...sourceFiles(resolve(root, 'src/server/routes')),
    ...sourceFiles(resolve(root, 'src/server/admin-routes')),
  ])).toEqual([])
})

// 生成任务及持久清理编排共用领域能力，不读取平台绑定。
it('生成和清理公共服务不携带平台连接', () => {
  expect(connectionDependencies([
    'src/server/generations/access-store.ts',
    'src/server/generations/create-preflight-store.ts',
    'src/server/generations/poll-store.ts',
    'src/server/generations/creation-store.ts',
    'src/server/generations/video-job-handlers.ts',
    'src/server/generations/single-initial-submission.ts',
    'src/server/job-recovery.ts',
    'src/server/media-cleanup-executor.ts',
    'src/server/takedown-resolution.ts',
    'src/server/generation-create.ts',
    'src/server/generation-failure.ts',
  ].map(path => resolve(root, path)))).toEqual([])
})

// 运营设置读取和保留策略只依赖领域能力，默认宿主装配必须留在平台入口。
it('设置和保留策略公共服务不携带平台连接', () => {
  expect(connectionDependencies([
    'src/server/settings.ts',
    'src/server/retention.ts',
    'src/server/notifications.ts',
    'src/server/account-export.ts',
    'src/server/account-deletion.ts',
    'src/server/admin-order-payment.ts',
    'src/server/uploads.ts',
    'src/server/shares.ts',
    'src/server/subscriptions.ts',
    'src/server/takedown.ts',
    'src/server/referrals.ts',
    'src/server/redeem.ts',
    'src/server/reports.ts',
    'src/server/runtime-config.ts',
    'src/server/probes.ts',
    'src/server/settings-admin-routes.ts',
    'src/server/admin-routes/users.ts',
    'src/server/admin-routes/orders.ts',
    'src/server/admin-routes/operations.ts',
    'src/server/admin-routes/stats.ts',
    'src/server/admin-routes/generations.ts',
    'src/server/admin-routes/takedowns.ts',
    'src/server/admin-routes/emails.ts',
  ].map(path => resolve(root, path)))).toEqual([])
})

// 只有明确生成的路由树例外；新增手写模块同样受文件长度门禁约束。
it('手写源码文件均少于500行', () => {
  const oversized = sourceFiles(resolve(root, 'src'))
    .filter(path => path !== resolve(root, 'src/routeTree.gen.ts'))
    .filter(path => readFileSync(path, 'utf8').split(/\r?\n/).length >= 500)
    .map(path => path.slice(root.length + 1))
  expect(oversized).toEqual([])
})

// Node宿主也使用中性HTTP合同，不能把Workers绑定作为仅类型依赖带回装配入口。
it('原生HTTP装配不引用Workers上下文兼容入口', () => {
  const violations = sourceFiles(resolve(root, 'src/server/platform'))
    .filter(path => path.split('/').at(-1)?.startsWith('native-'))
    .filter(path => {
      const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
      return source.statements.some(node => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && localModule(path, node.moduleSpecifier.text) === resolve(root, 'src/server/types.ts'))
    }).map(path => path.slice(root.length + 1))
  expect(violations).toEqual([])
})
