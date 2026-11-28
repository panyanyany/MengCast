import { createYirJobReader } from '../../src/server/video/yir-job-read'
import { sha256Hex } from '../../src/server/util'
import { expect, it } from 'vitest'
import { createFalProvider } from '../../src/server/video/fal'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'
import { createYirProvider } from '../../src/server/video/yir'

/** 协议故障不是服务商业务失败，不能直接触发生成退款。 */
it('Fal 已完成结果的损坏 JSON 保留解析异常', async () => {
  const provider = createFalProvider({ FAL_KEY: 'synthetic' }, async input =>
    String(input).endsWith('/status') ? Response.json({ status: 'COMPLETED' }) : new Response('{'))
  await expect(provider.status('remote', { statusUrl: 'https://fixture.invalid/status', responseUrl: 'https://fixture.invalid/result' }))
    .rejects.toBeInstanceOf(SyntaxError)
})

it('Fal 未知状态不能伪装成正常排队', async () => {
  const provider = createFalProvider({ FAL_KEY: 'synthetic' }, async () => Response.json({ status: 'NEW_STATUS' }))
  await expect(provider.status('remote', { statusUrl: 'https://fixture.invalid/status', responseUrl: 'https://fixture.invalid/result' }))
    .rejects.toThrow('Invalid Fal status')
})

it('NanoAPI 未知状态不能伪装成正常运行', async () => {
  const provider = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, async () => Response.json({ data: { status: 'NEW_STATUS' } }))
  await expect(provider.status('remote', {})).rejects.toThrow('Invalid NanoAPI status')
})

it('Yir 未知状态不能伪装成正常运行', async () => {
  const provider = createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' },
    async () => Response.json({ status: 'NEW_STATUS' }))
  await expect(provider.status('remote', {})).rejects.toThrow('Invalid Yir status')
})

it.each(['nanoapi', 'yir'] as const)('%s 损坏响应保留解析异常', async id => {
  const transport: typeof fetch = async () => new Response('{')
  const provider = id === 'nanoapi' ? createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, transport)
    : createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' }, transport)
  await expect(provider.status('remote', {})).rejects.toBeInstanceOf(SyntaxError)
})

/** 错误示范：服务商说成功但缺少输出，只能说明协议不完整，不能据此退款。 */
it.each([null, {}, { video: {} }, { video: { url: '' } }, { video: { url: ' ' } }, { video: { url: 42 } }])('Fal 成功但输出损坏时抛出协议异常：%j', async result => {
  const provider = createFalProvider({ FAL_KEY: 'synthetic' }, async input =>
    String(input).endsWith('/status') ? Response.json({ status: 'COMPLETED' }) : Response.json(result))
  await expect(provider.status('remote', { statusUrl: 'https://fixture.invalid/status', responseUrl: 'https://fixture.invalid/result' }))
    .rejects.toThrow('Invalid Fal result')
})

it.each([undefined, null, [], [{}], [{ url: '' }], [{ url: ' ' }], [{ url: 42 }]])('NanoAPI 成功但输出损坏时抛出协议异常：%j', async outputs => {
  const provider = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, async () => Response.json({ data: { status: 'succeeded', outputs } }))
  await expect(provider.status('remote', {})).rejects.toThrow('Invalid NanoAPI output')
})

it.each([undefined, {}, { availability: 'available' }, { availability: 'available', files: [] }])('Yir 成功但输出损坏时抛出协议异常：%j', async result => {
  const provider = createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' },
    async input => Response.json(String(input).includes('/status?') ? { status: 'succeeded' } : { id: 'remote', status: 'succeeded', result }))
  await expect(provider.status('remote', {})).rejects.toThrow('Invalid Yir video output')
})

for (const kind of ['scene', 'video'] as const) it.each([undefined, {}, { availability: 'available' }, { availability: 'available', files: [] }])(
  `Yir 持久${kind}读取器拒绝成功但损坏的输出：%j`, async result => {
    const reader = createYirJobReader({ YIR_API_KEY: 'synthetic' }, kind,
      async input => Response.json(String(input).includes('/status?') ? { status: 'succeeded' } : { id: 'remote', status: 'succeeded', result }))
    await expect(reader.status('remote', `YIR_API_KEY:sha256:${await sha256Hex('synthetic')}`)).rejects.toThrow(`Invalid Yir ${kind} protocol`)
  })

it.each([undefined, {}, { availability: 'available' }, { availability: 'available', files: [] }])('Yir 旧scene链成功但输出损坏时不继续付费：%j', async result => {
  const calls: string[] = []
  const provider = createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' },
    async (input, init) => {
      calls.push(init?.method ?? 'GET')
      return Response.json(String(input).includes('/status?') ? { status: 'succeeded' } : { id: 'remote', status: 'succeeded', result })
    })
  await expect(provider.status('remote', { stage: 'scene' })).rejects.toThrow('Invalid Yir scene output')
  expect(calls).toEqual(['GET', 'GET'])
})

it('明确的服务商失败仍返回业务失败，不被协议保护掩盖', async () => {
  const fal = createFalProvider({ FAL_KEY: 'synthetic' }, async () => Response.json({ status: 'COMPLETED', error: 'rejected', error_type: 'content_policy' }))
  const nano = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, async () => Response.json({ data: { status: 'failed', error: { type: 'content_policy', message: 'rejected' } } }))
  const yir = createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' }, async () => Response.json({ status: 'failed', error: { code: 'content_policy', message: 'rejected' } }))
  await expect(fal.status('remote', { statusUrl: 'https://fixture.invalid/status', responseUrl: 'https://fixture.invalid/result' })).resolves.toMatchObject({ state: 'failed', code: 'content_policy' })
  await expect(nano.status('remote', {})).resolves.toMatchObject({ state: 'failed', code: 'nanoapi_content_policy' })
  await expect(yir.status('remote', {})).resolves.toMatchObject({ state: 'failed', code: 'content_policy' })
})

it('读取成功响应正文中断时保留原异常及堆栈', async () => {
  const original = new Error('fixture response body interrupted'), stack = original.stack
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.error(original) } }))
  const fal = createFalProvider({ FAL_KEY: 'synthetic' }, async input =>
    String(input).endsWith('/status') ? Response.json({ status: 'COMPLETED' }) : broken())
  const nano = createNanoapiProvider({ NANOAPI_API_KEY: 'synthetic' }, async () => broken())
  const yir = createYirProvider({ YIR_API_KEY: 'synthetic', SITE_URL: 'https://fixture.invalid', SESSION_SECRET: 'synthetic' }, async () => broken())
  await expect(fal.status('remote', { statusUrl: 'https://fixture.invalid/status', responseUrl: 'https://fixture.invalid/result' })).rejects.toBe(original)
  await expect(nano.status('remote', {})).rejects.toBe(original)
  await expect(yir.status('remote', {})).rejects.toBe(original)
  expect(original.stack).toBe(stack)
})

it.each([{}, { statusUrl: 'https://fixture.invalid/status' }, { responseUrl: 'https://fixture.invalid/result' },
  { statusUrl: {}, responseUrl: 'https://fixture.invalid/result' }, { statusUrl: 'https://fixture.invalid/status', responseUrl: 42 },
  { statusUrl: ' ', responseUrl: 'https://fixture.invalid/result' }])('Fal 损坏持久元数据不请求服务商也不伪装业务失败：%j', async meta => {
  let calls = 0
  const provider = createFalProvider({ FAL_KEY: 'synthetic' }, async () => { calls++; return Response.json({ status: 'IN_QUEUE' }) })
  await expect(provider.status('remote', meta)).rejects.toThrow('Invalid Fal metadata')
  expect(calls).toBe(0)
})
