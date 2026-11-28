import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'
import { retryEditorialRequest } from './editorial-retry.ts'

export type Address = { address: string; family: number }
export type DiscoveryDependencies = {
  search: typeof fetch
  resolve: (hostname: string) => Promise<Address[]>
  request: (url: URL, address: Address) => Promise<Response>
}

export const editorialPageLimit = 1_048_576

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const reservedV6 = new BlockList()
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reservedV6.addSubnet(address, prefix, 'ipv6')
}

/** 只接受公网 HTTPS 来源。请求以校验过的 DNS 地址建立连接，TLS 仍核验原域名。 */
export function publicHttps(value: string, base?: URL) {
  const url = value.length <= 2048 ? URL.parse(value, base) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.endsWith('.')) {
    throw new Error('素材链接必须使用公网 HTTPS。')
  }
  url.hash = ''
  return url
}

function publicAddress({ address, family }: Address) {
  if (family === 4 && isIP(address) === 4) {
    const [first, second, third] = address.split('.').map(Number)
    return first > 0 && first < 224 && first !== 10 && first !== 127 &&
      !(first === 100 && second >= 64 && second <= 127) &&
      !(first === 169 && second === 254) && !(first === 172 && second >= 16 && second <= 31) &&
      !(first === 192 && (second === 168 || (second === 0 && [0, 2].includes(third)) || (second === 88 && third === 99))) &&
      !(first === 198 && ([18, 19].includes(second) || (second === 51 && third === 100))) &&
      !(first === 203 && second === 0 && third === 113)
  }
  // IPv6 仅接受当前全球单播地址，排除协议分配、文档用途及可映射地址。
  return family === 6 && isIP(address) === 6 && globalV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6')
}

function pinnedRequest(url: URL, selected: Address, timeoutMs = 12_000): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      agent: false,
      family: selected.family,
      // 使用常见的浏览器请求头，并允许同一入口读取原文、订阅和媒体。
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
        Accept: '*/*',
      },
      lookup: (_hostname, _options, callback) => callback(null, selected.address, selected.family),
      signal: AbortSignal.timeout(timeoutMs),
    }, incoming => {
      const headers = new Headers()
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) value.forEach(item => headers.append(name, item))
        else if (value !== undefined) headers.append(name, value)
      }
      const status = incoming.statusCode ?? 500
      if (status < 200 || status === 204 || status === 205 || status === 304) {
        incoming.destroy()
        resolve(new Response(null, { status: Math.max(200, status), headers }))
        return
      }
      resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }))
    })
    request.once('error', reject)
    request.end()
  })
}

export const editorialNetwork: DiscoveryDependencies = {
  search: (...args) => fetch(...args),
  resolve: hostname => lookup(hostname, { all: true }),
  request: pinnedRequest,
}

/** 重定向重新校验公开地址，避免候选链接跳到宿主或内网。 */
export async function requestPublic(initial: URL, deps: DiscoveryDependencies, timeoutMs?: number) {
  let url = initial
  for (let redirects = 0; redirects <= 3; redirects++) {
    const addresses = await deps.resolve(url.hostname)
    if (!addresses.length || !addresses.every(publicAddress)) throw new Error('素材链接解析到非公网地址。')
    const address = addresses.find(address => address.family === 4) ?? addresses[0]
    const response = await retryEditorialRequest(() =>
      timeoutMs !== undefined && deps.request === pinnedRequest
        ? pinnedRequest(url, address, timeoutMs)
        : deps.request(url, address))
      .catch(() => { throw new Error('无法连接素材来源。') })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location || redirects === 3) throw new Error('素材链接的重定向不可用。')
      url = publicHttps(location, url)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`素材来源返回 HTTP ${response.status}。`)
    }
    return { response, url }
  }
  throw new Error('素材链接的重定向不可用。')
}

/** 诊断可记录超限时观察到的体积，无需保留响应内容。 */
export class EditorialBodyLimitError extends Error {
  constructor(readonly bytes: number, readonly limitBytes: number, readonly sizeSource: 'declared' | 'read') {
    super('素材响应超过体积上限。')
  }
}

/** 对分块响应也执行体积限制，头部声明不能替代实际计数。 */
export async function limitedBody(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get('content-length'))
  if (declared > maxBytes) {
    await response.body?.cancel()
    throw new EditorialBodyLimitError(declared, maxBytes, 'declared')
  }
  if (!response.body) throw new Error('素材响应为空。')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > maxBytes) {
        await reader.cancel()
        throw new EditorialBodyLimitError(size, maxBytes, 'read')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

export function responseContentType(response: Response) {
  return response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
}

/** 通过同一公网边界读取新闻或素材来源的原始 HTML。 */
export async function readEditorialPage(address: string, deps: DiscoveryDependencies = editorialNetwork) {
  const { response, url } = await requestPublic(publicHttps(address), deps)
  if (!['text/html', 'application/xhtml+xml'].includes(responseContentType(response))) {
    await response.body?.cancel()
    return undefined
  }
  return { html: (await limitedBody(response, editorialPageLimit)).toString('utf8'), url }
}
