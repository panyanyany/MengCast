import { isIP } from 'node:net'

type Metadata = { clientIp: string | null; country: null }
const address = (value: string | null) => {
  const ip = value?.startsWith('::ffff:') ? value.slice(7) : value
  return ip && isIP(ip) ? ip : null
}
/** 默认只信实际socket；显式本机代理必须覆盖单值X-Real-IP，国家未知就保持NULL。 */
export function createNativeRequestMetadata(trustedProxyAddresses: readonly string[] = []) {
  const proxies = new Set(trustedProxyAddresses.map(value => {
    const parsed = address(value)
    if (!parsed) throw new Error('Invalid trusted proxy address')
    return parsed
  }))
  const requests = new WeakMap<Request, Metadata>()
  return {
    capture(request: Request, peer: string | null) {
      const socketIp = address(peer)
      requests.set(request, { clientIp: socketIp && proxies.has(socketIp)
        ? address(request.headers.get('x-real-ip')) : socketIp, country: null })
    },
    read(request: Request): Metadata { return requests.get(request) ?? { clientIp: null, country: null } },
  }
}
