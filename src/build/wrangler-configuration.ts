import { readFileSync } from 'node:fs'
import ts from 'typescript'

/** Node构建与doctor共用现JSONC解析，不把Wrangler文件当作严格JSON。 */
export function readWranglerConfig(file: string): Record<string, unknown> {
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'))
  if (error) throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
  const parsed: unknown = config
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Wrangler configuration root')
  return Object.fromEntries(Object.entries(parsed))
}

/** 仅白名单三键可用于构建公开配置；不复制私有vars或宿主凭据。 */
export function publicWranglerValues(configuration: Record<string, unknown>) {
  const vars = configuration.vars
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) throw new Error('Invalid public Wrangler variables')
  const read = (key: string) => {
    const value: unknown = Reflect.get(vars, key)
    if (value !== undefined && typeof value !== 'string') throw new Error('Invalid public Wrangler variable type')
    return value
  }
  const SITE_URL = read('SITE_URL')
  if (SITE_URL === undefined) throw new Error('Missing public site origin')
  const API_URL = read('API_URL')
  // 两Wrangler登记的空API值表示默认Workers沿同源相对请求。
  return { SITE_URL, DEPLOY_TARGET: read('DEPLOY_TARGET'), API_URL: API_URL?.trim() ? API_URL : undefined }
}
