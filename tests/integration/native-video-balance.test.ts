import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { fetchVideoBalance, queryVideoBalance } from '../../src/server/video-balance'
import type { VideoBalanceConfiguration } from '../../src/server/video-balance'

const protocols = [
  { id: 'fal', key: 'FAL_KEY', url: 'https://api.fal.ai/v1/account/billing?expand=credits',
    authorization: 'Key local-secret', body: { credits: { current_balance: '12.5', currency: 'EUR' } }, provider: 'fal' },
  { id: 'nanoapi', key: 'NANOAPI_API_KEY', url: 'https://api.nanoapi.ai/v1/balance',
    authorization: 'Bearer local-secret', body: { data: { available: '12.5', currency: 'EUR' } }, provider: 'NanoAPI' },
  { id: 'yir', key: 'YIR_API_KEY', url: 'https://gateway.yir.ai/v1/balance',
    authorization: 'Bearer local-secret', body: { available_amount: '12.5', currency: 'EUR' }, provider: 'yir' },
]

/** 仅投影已注册官方地址到本机HTTP；未知地址直接失败，绝不转发外网。 */
async function localBalance(protocol: typeof protocols[number]) {
  let status = 200, body = JSON.stringify(protocol.body), requests = 0
  let parsedError: unknown
  let received: { method?: string; url?: string; authorization?: string } | undefined
  const server = createServer((request, response) => {
    requests++
    received = { method: request.method, url: request.url, authorization: request.headers.authorization }
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本机余额HTTP未监听TCP端口')
  const transport: typeof fetch = async (input, init) => {
    expect(input).toBe(protocol.url)
    const url = new URL(protocol.url)
    const response = await fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init)
    expect(received).toEqual({ method: 'GET', url: url.pathname + url.search, authorization: protocol.authorization })
    const parse = response.json.bind(response)
    // 捕获真实HTTP响应解析器产生的原错，验证业务层没有包装或吞掉它。
    response.json = async () => {
      try { return await parse() }
      catch (error) { parsedError = error; throw error }
    }
    return response
  }
  return { transport, get requests() { return requests }, get parsedError() { return parsedError },
    respond(code: number, value: string) { status = code; body = value },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

for (const protocol of protocols) {
  const configuration: VideoBalanceConfiguration = { APP_ENV: 'development', VIDEO_PROVIDER: protocol.id,
    [protocol.key]: 'local-secret' }

  it(`${protocol.id}真实本机HTTP遵守余额地址、鉴权与金额协议；缺密钥不得发请求`, async () => {
    const f = await localBalance(protocol)
    try {
      expect(await queryVideoBalance(configuration, f.transport)).toEqual({ status: 'ok',
        provider: protocol.provider, amount: 12.5, currency: 'EUR' })
      expect(await fetchVideoBalance(configuration, f.transport)).toEqual({ provider: protocol.provider, amount: 12.5, currency: 'EUR' })
      expect(f.requests).toBe(2)
      expect(await queryVideoBalance({ ...configuration, [protocol.key]: '  ' }, f.transport))
        .toEqual({ status: 'no_key', keyName: protocol.key })
      expect(f.requests).toBe(2)
    } finally { await f.close() }
  })

  it(`${protocol.id}有效未知余额与HTTP失败维持原状态，坏JSON原SyntaxError及堆栈向上传播`, async () => {
    const f = await localBalance(protocol)
    try {
      f.respond(200, '{}')
      expect(await queryVideoBalance(configuration, f.transport)).toEqual({ status: 'unreadable' })
      f.respond(401, '{')
      expect(await queryVideoBalance(configuration, f.transport)).toEqual({ status: 'unauthorized', keyName: protocol.key })
      f.respond(403, '{')
      expect(await queryVideoBalance(configuration, f.transport)).toEqual(protocol.id === 'fal'
        ? { status: 'forbidden', keyName: protocol.key } : { status: 'http', code: 403 })
      f.respond(503, '{')
      expect(await queryVideoBalance(configuration, f.transport)).toEqual({ status: 'http', code: 503 })
      await expect(fetchVideoBalance(configuration, f.transport)).rejects.toThrow('video balance HTTP 503')
      f.respond(200, '{')
      let observed: unknown
      try { await fetchVideoBalance(configuration, f.transport) }
      catch (error) { observed = error }
      expect(observed).toBeInstanceOf(SyntaxError)
      expect(observed).toBe(f.parsedError)
      if (!(observed instanceof Error) || !(f.parsedError instanceof Error)) throw new Error('缺少原解析异常')
      expect(observed.stack).toBe(f.parsedError.stack)
    } finally { await f.close() }
  })
}

it('mock不触碰传输，原网络错误对象及堆栈不能被转换成未配置', async () => {
  const original = new Error('本机传输失败')
  let requests = 0
  const transport: typeof fetch = async () => { requests++; throw original }
  expect(await queryVideoBalance({ APP_ENV: 'development', VIDEO_PROVIDER: 'mock' }, transport)).toEqual({ status: 'mock' })
  expect(requests).toBe(0)
  await expect(fetchVideoBalance({ VIDEO_PROVIDER: 'fal', FAL_KEY: 'local-secret' }, transport)).rejects.toBe(original)
  expect(original.stack).toContain('本机传输失败')
  expect(requests).toBe(1)
})
