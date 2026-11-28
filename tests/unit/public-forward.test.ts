import { createServer } from 'node:http'
import { expect, it, vi } from 'vitest'
import { forwardPublicRequest } from '../../src/runtime/public-forward'

it('真实HTTP有界超时返回503，成功响应不含上游Cookie且HEAD取消正文', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/slow') return
    response.setHeader('set-cookie', 'private'); response.end('bytes')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const base = `http://127.0.0.1:${address.port}`, log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const timeout = await forwardPublicRequest(new URL('/slow', base), { method: 'GET' }, fetch, 30)
    expect(timeout.status).toBe(503); expect(timeout.headers.get('cache-control')).toBe('no-store')
    expect(log.mock.calls[0]?.[1]).toBeInstanceOf(Error)
    const ok = await forwardPublicRequest(new URL('/ok', base), { method: 'GET' })
    expect(await ok.text()).toBe('bytes'); expect(ok.headers.get('set-cookie')).toBeNull()
    const head = await forwardPublicRequest(new URL('/ok', base), { method: 'HEAD' })
    expect(head.status).toBe(200); expect(await head.text()).toBe('')
  } finally {
    log.mockRestore(); server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
it('只捕获传输网络失败，未知程序错误保持原始对象', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const network = new TypeError('connection failed'), bug = new Error('program error')
    expect((await forwardPublicRequest(new URL('https://api.example/v/id'), { method: 'GET' }, vi.fn().mockRejectedValue(network))).status).toBe(503)
    expect(log).toHaveBeenCalledWith('Public upstream unavailable', network)
    await expect(forwardPublicRequest(new URL('https://api.example/v/id'), { method: 'GET' }, vi.fn().mockRejectedValue(bug))).rejects.toBe(bug)
  } finally { log.mockRestore() }
})
