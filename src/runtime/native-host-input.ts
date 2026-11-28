import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { parseNativeConfiguration } from './native-config'
import { NativeConfigurationError,type NativeConfigurationInput } from './native-config-values'

/** 私有JSON只授予宿主参数；业务配置仍走已有普通配置解析，不读取环境或文件。 */
export function parseNativeHostInput(source: NativeConfigurationInput,text: string) {
  const invalid = (key: string): never => { throw new NativeConfigurationError(key,'invalid private host input') }
  function record(value: unknown,key: string,keys: readonly string[]): Record<string,unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(key)
    const result = value as Record<string,unknown>
    if (Object.keys(result).some(name => !keys.includes(name))) return invalid(key)
    return result
  }
  function string(value: unknown,key: string): string {
    if (typeof value !== 'string' || !value || value.includes('\0')) return invalid(key)
    return value
  }
  function number(value: unknown,key: string): number {
    if (typeof value !== 'number') return invalid(key)
    return value
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { return invalid('host') }
  const host = record(value,'host',['runtime','dump','trustedProxyAddresses','dynamicDirectory'])
  const runtime = record(host.runtime,'runtime',['project','listen','limits'])
  const listen = record(runtime.listen,'runtime.listen',['host','port'])
  const limits = record(runtime.limits,'runtime.limits',['auth','upload','generation','diagnostics'])
  const policy = (key: string) => {
    const input = record(limits[key],`runtime.limits.${key}`,['count','seconds'])
    return { count: number(input.count,`runtime.limits.${key}.count`),seconds: number(input.seconds,`runtime.limits.${key}.seconds`) }
  }
  // project/listen/各限额的值域只复用现parser，不复制Wrangler默认值或绕过校验。
  const configuration = parseNativeConfiguration(source,{ project: string(runtime.project,'runtime.project'),
    listen: { host: string(listen.host,'runtime.listen.host'),port: number(listen.port,'runtime.listen.port') },
    limits: { auth: policy('auth'),upload: policy('upload'),generation: policy('generation'),diagnostics: policy('diagnostics') } })
  const dump = record(host.dump,'dump',['service','serviceFile','schema'])
  const service = string(dump.service,'dump.service'), serviceFile = string(dump.serviceFile,'dump.serviceFile')
  if (!/^[a-zA-Z0-9_-]+$/.test(service)) return invalid('dump.service')
  if (!isAbsolute(serviceFile)) return invalid('dump.serviceFile')
  const schema = string(dump.schema,'dump.schema')
  const addresses = host.trustedProxyAddresses === undefined ? [] : host.trustedProxyAddresses
  if (!Array.isArray(addresses)) return invalid('trustedProxyAddresses')
  const trustedProxyAddresses = addresses.map(value => {
    if (typeof value !== 'string' || !isIP(value)) return invalid('trustedProxyAddresses')
    return value
  })
  const dynamicDirectory = host.dynamicDirectory === undefined ? undefined : string(host.dynamicDirectory,'dynamicDirectory')
  if (dynamicDirectory !== undefined && !isAbsolute(dynamicDirectory)) return invalid('dynamicDirectory')
  // service文件由部署者私下维护；原生libpq解释TLS、证书及未知参数，不重新实现连接串。
  return { configuration,dump: { connection: { service,serviceFile },schema },trustedProxyAddresses, ...(dynamicDirectory === undefined ? {} : { dynamicDirectory }) }
}
