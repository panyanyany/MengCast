/** 有界公开传输只接宿主已验证的固定目标，不读取客户端身份。 */
export async function forwardPublicRequest(target: URL, init: RequestInit, transport: typeof fetch = fetch, timeoutMs = 10_000) {
  let response: Response
  try {
    response = await transport(target, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    // 仅网络和超时属于可准确处理的依赖故障；其它异常继续保留对象和堆栈。
    if (!(error instanceof TypeError) && !(error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name))) throw error
    console.error('Public upstream unavailable', error)
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  if (init.method === 'HEAD') await response.body?.cancel()
  return new Response(init.method === 'HEAD' ? null : response.body, { status: response.status, headers })
}
