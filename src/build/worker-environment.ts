import { readFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

/** 主机专用字段由环境加载和密钥同步共同排除。 */
export const nativeHostOnlyFields = [
  'HOST_KIND', 'DATABASE_URL', 'DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_NAME', 'DATABASE_USER', 'DATABASE_PASSWORD', 'DATABASE_SSLMODE',
  'REDIS_URL', 'REDIS_HOST', 'REDIS_PORT', 'REDIS_DB', 'REDIS_USER', 'REDIS_PASSWORD', 'REDIS_TLS',
  'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'VIDEO_GENERATION_API_KEY', 'SEARCH_PROVIDER', 'SEARCH_API_KEY',
  'MENGCAST_WORKBENCH_USERNAME', 'MENGCAST_WORKBENCH_PASSWORD_HASH', 'MENGCAST_WORKBENCH_ORIGIN',
  'MENGCAST_WORKBENCH_DIR', 'MENGCAST_WORKBENCH_RELEASE',
  'MENGCAST_TEXT_API_BASE', 'MENGCAST_TEXT_API_KEY', 'MENGCAST_TEXT_MODEL', 'MENGCAST_TEXT_FALLBACKS', 'MENGCAST_TEXT_VISION',
  'KIE_API_KEY', 'MENGCAST_KIE_FALLBACK_RESOLUTION', 'BRAVE_SEARCH_API_KEY', 'MENGCAST_CHROME_PATH',
  'FISH_API_KEY', 'MENGCAST_CAT_VOICE_ID', 'MENGCAST_DOG_VOICE_ID',
]

/** 示例登记的 Worker 密钥；主机身份与原生宿主凭据不属于 Worker。 */
export function exampleSecrets(text: string, vars: Record<string, unknown> = {}) {
  return new Map([...text.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=(.*)$/gm)]
    .filter(match => !(match[1] in vars) && !nativeHostOnlyFields.includes(match[1]))
    .map(match => [match[1], match[2].trim()]))
}

/** 只投影已登记的运行时字段，不把整个进程环境传播到 Worker。 */
export function workerEnvironment(vars: unknown, input: Record<string, string | undefined>, example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')) {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) throw new Error('Invalid Worker variables')
  const registeredVars = Object.fromEntries(Object.entries(vars))
  const secrets = exampleSecrets(example, registeredVars)
  const values = Object.fromEntries([...new Set([...Object.keys(registeredVars), ...secrets.keys()])]
    .filter(name => input[name] !== undefined && !nativeHostOnlyFields.includes(name)).map(name => [name, input[name]!]))
  const bindings = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { type: secrets.has(name) ? 'secret_text' as const : 'plain_text' as const, value }]))
  const selectedSecrets = Object.entries(values).filter(([name]) => secrets.has(name))
  return { values, bindings, secretNames: selectedSecrets.map(([name]) => name), secretValues: selectedSecrets.map(([, value]) => value).filter(Boolean) }
}

/** 绑定展示可能对换行和引号进行 JSON 转义，两种形式都不能泄露密钥。 */
export function redactWorkerSecrets(message: string, values: string[], names: string[] = []) {
  // 错误示范：只替换完整值会漏掉绑定表截断后的长密钥前缀。
  const safeMessage = message.split('\n').map(line => {
    const plain = stripVTControlCharacters(line)
    const binding = /\benv\.([A-Z][A-Z0-9_]*)\s+\(/.exec(plain)
    return binding && names.includes(binding[1]) ? `${plain.slice(0, binding.index)}env.${binding[1]} ("(hidden)")` : line
  }).join('\n')
  return values.filter(Boolean).reduce((text, value) => {
    for (const form of [value, JSON.stringify(value).slice(1, -1)]) text = text.split(form).join('(hidden)')
    return text
  }, safeMessage)
}
