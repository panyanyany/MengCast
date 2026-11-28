import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { NGINX_BUILD_METADATA } from '../src/build/nginx-proxy'
import { readProjectEnvironment } from '../src/build/project-environment'
import { nativeListener, NativeConfigurationError } from '../src/runtime/native-config-values'
import { publicOrigin } from '../src/shared/urls'

class NginxInputError extends Error {}

class NginxOperationError extends Error {
  constructor(readonly phase: string, cause: unknown) {
    super(phase, { cause })
  }
}

/** 只标记失败操作，保留底层异常供 CLI 选择安全字段。 */
async function nginxOperation<T>(phase: string, operation: () => T | Promise<T>): Promise<T> {
  try { return await operation() }
  catch (error) { throw new NginxOperationError(phase, error) }
}

/** 底层错误的正文可能包含私有输入，只输出受控错误码和项目源码位置。 */
function reportFailure(error: unknown) {
  if (error instanceof NginxInputError) {
    console.error(error.message)
    return
  }
  const cause = error instanceof NginxOperationError ? error.cause : error
  const phase = error instanceof NginxOperationError ? error.phase : '生成 NGINX 配置'
  const code = (cause as NodeJS.ErrnoException | undefined)?.code
  const safeCode = typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : undefined
  const frames = cause instanceof Error ? cause.stack?.split('\n').slice(1)
    .flatMap(line => line.match(/\/((?:scripts|src)\/[A-Za-z0-9_./-]+:\d+:\d+)\)?$/)?.[1] ?? []).slice(0, 4) : []
  console.error(phase + '失败', { ...(safeCode ? { code: safeCode } : {}), ...(frames?.length ? { locations: frames } : {}) })
}

/** 公开地址只用于域名路由和固定 Host，不让配置文本进入 NGINX 指令。 */
function publicAddress(value: string | undefined, key: string) {
  try {
    const url = new URL(publicOrigin(value ?? ''))
    const labels = url.hostname.split('.')
    if (url.hostname.length <= 253 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return url
  } catch { /* 输入错误统一按配置键报告。 */ }
  throw new NginxInputError(`${key} 必须是使用域名或 IPv4 的 HTTP(S) 来源`)
}

/** 仅读取需要的 JSON 数据，错误消息不回显文件内容。 */
function parseJson(text: string, label: string) {
  try { return JSON.parse(text) }
  catch (error) {
    if (error instanceof SyntaxError) throw new NginxInputError(label + '不是有效的 JSON')
    throw error
  }
}

/** 只读取 API 宿主的回环监听，生成配置无需业务凭据。 */
async function apiListener(file: string) {
  const text = await nginxOperation('读取 API 宿主 JSON', () => readFile(file, 'utf8'))
  const listen = parseJson(text, 'API 宿主配置')?.runtime?.listen
  try {
    const { host, port } = nativeListener(listen?.host, listen?.port)
    return `${host === '::1' ? '[::1]' : host}:${port}`
  } catch (error) {
    if (error instanceof NativeConfigurationError) throw new NginxInputError(
      error.key === 'listen.host' ? 'API 宿主 runtime.listen.host 必须是回环地址' : 'API 宿主 runtime.listen.port 必须是有效端口')
    throw error
  }
}

/** include 路径须为单个文件，拒绝 NGINX 变量、通配符和控制字符。 */
function quotedPath(path: string) {
  if ([...path].some(char => '$*?[]'.includes(char) || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new NginxInputError('前端产物路径含 NGINX 不支持的字符')
  }
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** 复用构建片段，原子写出可在 http 层引入的站点配置。 */
export async function generateNginx(args: string[], root = process.cwd(), environment: Record<string, string | undefined> = process.env) {
  const { values } = await nginxOperation('解析参数（pnpm nginx:generate [--env-file 文件] [--api-host 文件] [--output 文件]）', () =>
    parseArgs({ args, options: {
      'env-file': { type: 'string' }, 'api-host': { type: 'string' }, output: { type: 'string' },
    } }))
  const envFile = resolve(root, values['env-file'] ?? '.env')
  const source = await nginxOperation('读取环境文件', async () => {
    if (values['env-file'] !== undefined) await access(envFile)
    return readProjectEnvironment(environment, envFile)
  })
  const site = publicAddress(source.SITE_URL, 'SITE_URL')
  const api = publicAddress(source.API_URL, 'API_URL')
  if (site.hostname === api.hostname) throw new NginxInputError('SITE_URL 和 API_URL 必须使用不同域名')
  const listener = await apiListener(resolve(root, values['api-host'] ?? '.local/runtime/api.json'))

  const frontend = resolve(root, 'dist/frontend')
  const proxyFile = resolve(frontend, 'nginx-public-proxy.conf')
  const mapsFile = resolve(frontend, 'nginx-static-maps.conf')
  const staticFile = resolve(frontend, 'nginx-static.conf')
  const metadataText = await nginxOperation('读取 VPS 构建元数据', () =>
    readFile(resolve(frontend, NGINX_BUILD_METADATA), 'utf8'))
  const metadata = parseJson(metadataText, '构建元数据')
  // 错误示范：只比较公开代理片段会遗漏主站地址和构建目标的变化。
  if (metadata?.target !== 'vps') throw new NginxInputError('构建目标必须为 VPS，请重新构建')
  if (metadata.siteUrl !== site.origin) throw new NginxInputError('SITE_URL 与构建产物不一致，请重新构建')
  if (metadata.apiUrl !== api.origin) throw new NginxInputError('API_URL 与构建产物不一致，请重新构建')

  await Promise.all([
    nginxOperation('读取静态页面映射片段', () => access(mapsFile)),
    nginxOperation('读取静态页面规则片段', () => access(staticFile)),
    nginxOperation('读取公开代理片段', () => access(proxyFile)),
    nginxOperation('读取静态页面安全清单', () => access(resolve(frontend, 'client/static-security-headers.json'))),
  ])
  const template = await nginxOperation('读取 NGINX 模板', () =>
    readFile(new URL('../ops/nginx.conf.example', import.meta.url), 'utf8'))

  const replacements: Record<string, string> = {
    SITE_HOST: site.hostname, API_HOST: api.hostname, API_AUTHORITY: api.host, API_LISTEN: listener,
    CLIENT: quotedPath(resolve(frontend, 'client')), NGINX_STATIC_CONF: quotedPath(staticFile),
    NGINX_STATIC_MAPS_CONF: quotedPath(mapsFile), NGINX_PUBLIC_PROXY_CONF: quotedPath(proxyFile),
  }
  const text = template.replace(/\{\{([^{}]+)\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(replacements, key)) throw new NginxInputError('NGINX 模板含未知占位符')
    return replacements[key]!
  })
  const output = resolve(root, values.output ?? `.tmp/nginx/${site.hostname}.conf`)
  await nginxOperation('创建输出目录', () => mkdir(dirname(output), { recursive: true }))
  const temporary = `${output}.${randomUUID()}.tmp`
  let written = false
  try {
    await nginxOperation('写入临时配置', () => writeFile(temporary, text, { flag: 'wx' }))
    written = true
    await nginxOperation('替换输出配置', () => rename(temporary, output))
  } catch (error) {
    const cause = error instanceof NginxOperationError ? error.cause : error
    if (written || (cause as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      // 错误示范：在 finally 中直接删除临时文件会用清理异常覆盖写入首因。
      await nginxOperation('清理临时配置', () => rm(temporary, { force: true })).catch(reportFailure)
    }
    throw error
  }
  return output
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  generateNginx(process.argv.slice(2)).then(output => console.log('已生成 NGINX HTTP 配置', output)).catch(error => {
    reportFailure(error)
    process.exitCode = 1
  })
}
