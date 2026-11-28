import { createServer } from 'node:http'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { expect, it } from 'vitest'
import { sha256Hex } from '../../src/server/util'
import { createYirVideoProvider } from '../../src/server/video/yir-video'
import { createYirSceneProvider } from '../../src/server/video/yir-scene'

/** 供应商只读协议只映射本例端口；原路径/请求方法/redirect策略全部实际观察。 */
async function fixture() {
  const sockets = new Set<Socket>(), calls: { method: string; path: string; auth: string | undefined; redirect: RequestRedirect | undefined }[] = []
  let summary: unknown = { status: 'succeeded' }, raw: string | undefined, code = 200, drop = false
  let job: Record<string, unknown> = { id: 'job', status: 'succeeded', result: { availability: 'available', files: [
    { url: 'https://output.synthetic/video.mp4', media_type: 'video/mp4' }] }, billing: { status: 'settled', total_charged_by_yir: '0.12' } }
  let networkError: unknown, networkStack: string | undefined, redirect: RequestRedirect | undefined
  const server = createServer((request, response) => {
    calls.push({ method: request.method ?? '', path: request.url ?? '', auth: request.headers.authorization, redirect })
    if (drop) { request.socket.destroy(); return }
    response.setHeader('Connection', 'close'); response.statusCode = code
    if (code === 302) response.setHeader('Location', 'https://must-not-follow.invalid/paid')
    response.end(raw ?? JSON.stringify(request.url?.includes('/status?') ? summary : job))
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  async function close() {
    const done = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
    for (const socket of sockets) socket.destroy(); await done
  }
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing own HTTP port')
    const origin = `http://127.0.0.1:${address.port}`
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input)); redirect = init?.redirect
      if (url.origin !== 'https://gateway.yir.ai' || !['/v1/jobs/job','/v1/jobs/job/status'].includes(url.pathname)
        || (url.pathname.endsWith('/status') ? url.search !== '?wait=0' : !!url.search) || url.hash) throw new Error('Blocked non-harness URL')
      const target = new URL(url.pathname + url.search, origin); if (target.origin !== origin) throw new Error('Blocked non-harness origin')
      try { return await fetch(target, init) }
      catch (error) { networkError = error; networkStack = error instanceof Error ? error.stack : undefined; throw error }
    }
    const config = { YIR_API_KEY: 'synthetic-readonly' }, identity = `YIR_API_KEY:sha256:${await sha256Hex(config.YIR_API_KEY)}`
    const video = createYirVideoProvider(config, transport), scene = createYirSceneProvider(config, transport)
    return { close, calls, identity, video, scene, status: () => video.status('job', identity),
      summary(value: unknown) { summary = value }, job(value: Record<string, unknown>) { job = value },
      billing(value: unknown) { job.billing = value }, response(value: string, status = 200) { raw = value; code = status },
      drop() { drop = true }, networkError: () => networkError, networkStack: () => networkStack }
  } catch (error) { await close(); throw error }
}
it('completed只读实际video/mp4和真实费用，包括明确0；未知不伪造0', async () => {
  const f = await fixture()
  try {
    expect(await f.status()).toEqual({ state: 'completed', output: { url: 'https://output.synthetic/video.mp4', mediaType: 'video/mp4' }, costCents: 12 })
    f.billing({ status: 'settled', total_charged_by_yir: 0 }); expect(await f.status()).toMatchObject({ costCents: 0 })
    for (const amount of [null, undefined, '', '   ']) {
      f.billing({ status: 'settled', total_charged_by_yir: amount })
      const result = await f.status(); expect(result.state).toBe('completed'); expect('costCents' in result ? result.costCents : null).toBeUndefined()
    }
    for (const amount of [true, false, 'bad', -1, '21474836.48']) {
      f.billing({ status: 'settled', total_charged_by_yir: amount }); await expect(f.status()).rejects.toThrow('Invalid Yir video protocol')
    }
    expect(f.calls.every(call => call.method === 'GET' && call.redirect === 'manual' && call.auth === 'Bearer synthetic-readonly')).toBe(true)
  } finally { await f.close() }
})
it('pending严格白名单，failed保code/retryable但不回显远端正文，未知status明确错', async () => {
  const f = await fixture()
  try {
    for (const status of ['queued','running','delivering']) { f.summary({ status }); expect(await f.status()).toEqual({ state: 'pending' }) }
    f.summary({ status: 'failed', error: { code: 'provider_error', retryable: false, message: 'secret signed URL' } })
    expect(await f.status()).toEqual({ state: 'failed', code: 'provider_error', message: 'yir video job failed', retryable: false })
    f.summary({ status: 'cancelled' }); expect(await f.status()).toMatchObject({ state: 'failed', code: 'yir_cancelled' })
    for (const status of ['unknown','success','',null]) { f.summary({ status }); await expect(f.status()).rejects.toThrow('Invalid Yir video protocol') }
    expect(f.calls.every(call => call.path === '/v1/jobs/job/status?wait=0')).toBe(true)
  } finally { await f.close() }
})
it('当前身份及Job/type/HTTPS严格核验，scene图像能力保留而不误充video', async () => {
  const f = await fixture()
  try {
    await expect(f.video.status('job', 'other')).rejects.toThrow('credential identity changed'); expect(f.calls).toHaveLength(0)
    for (const patch of [{ id: 'other' }, { status: 'running' }, { result: { availability: 'available', files: [{ url: 'http://output.synthetic/v', media_type: 'video/mp4' }] } }]) {
      f.job({ id: 'job', status: 'succeeded', ...patch }); await expect(f.status()).rejects.toThrow('Invalid Yir video protocol')
    }
    f.job({ id: 'job', status: 'succeeded', result: { availability: 'available', files: [{ url: 'https://output.synthetic/image', media_type: 'image/png' }] } })
    await expect(f.status()).rejects.toThrow('Invalid Yir video protocol')
    expect(await f.scene.status('job', f.identity)).toEqual({ state: 'completed', output: { url: 'https://output.synthetic/image', mediaType: 'image/png' }, costCents: undefined })
  } finally { await f.close() }
})
it('实际网络原异常及stack不包装，JSON协议错不降pending，302拒绝跟随', async () => {
  const f = await fixture()
  try {
    f.response('{broken'); await expect(f.status()).rejects.toBeInstanceOf(SyntaxError)
    f.response('{}', 302); const redirect: unknown = await f.status().catch(error => error)
    expect(redirect).toBeInstanceOf(Error); expect(String(redirect)).toContain('Yir redirect refused')
    expect(f.networkError()).toBeUndefined()
    f.drop(); const error: unknown = await f.status().catch(value => value)
    expect(error).toBe(f.networkError()); expect(error instanceof Error ? error.stack : undefined).toBe(f.networkStack())
    expect(f.calls).toHaveLength(3); expect(f.calls.every(call => call.method === 'GET')).toBe(true)
  } finally { await f.close() }
})
