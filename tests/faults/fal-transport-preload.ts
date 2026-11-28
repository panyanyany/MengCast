export {}
// 仅显式传入 --import 的测试子进程生效；产品请求、解析和持久化仍由实际产物执行。
const origin = process.env.E3_FAL_FIXTURE_ORIGIN
if (!origin) throw new Error('Missing E3 fixture origin')
const parsed = new URL(origin)
if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password || parsed.pathname !== '/') throw new Error('Invalid E3 loopback fixture origin')
const originalFetch = globalThis.fetch
let count = 0
globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init)
  const url = new URL(request.url)
  if (url.origin === 'https://queue.fal.run') {
    const mapped = new URL(url.pathname + url.search, parsed)
    // 映射真实HTTP目的地，不构造响应，不修改请求正文、方法或授权头。
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer()
    const response = await originalFetch(mapped, { method: request.method, headers: request.headers, body, redirect: 'manual', signal: request.signal })
    process.send?.({ kind: 'e3-fal-response-headers', count: ++count, status: response.status })
    return response
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('E3 fixture blocked external HTTP')
  return originalFetch(input, init)
}
