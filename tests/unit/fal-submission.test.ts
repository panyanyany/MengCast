import { expect, it, vi } from 'vitest'
import { defaultStyle, site } from '#/config/site'
import { sha256Hex } from '#/server/util'
import { createFalProvider } from '#/server/video/fal'

const env = { FAL_KEY: 'fixture-secret' }
const input = () => ({ generationId: 'gen', style: defaultStyle, durationSeconds: 12,
  imageUrl: 'https://media.example/u?x="中"', sourceVideoUrl: 'https://media.example/source.mp4',
  sourceVideoKey: 'templates/source.mp4', webhookUrl: 'https://api.example/callback?a=1&b=2', meta: {} })

it('prepare异步零网络、冻结完整原文本且不包含密钥', async () => {
  const transport = vi.fn<typeof fetch>()
  const plan = await createFalProvider(env, transport).prepareInitial(input())
  expect(transport).not.toHaveBeenCalled()
  expect(plan).toEqual({ provider: 'fal', stage: 'single', schemaVersion: 1,
    endpoint: `https://queue.fal.run/${site.video.falModel}?fal_webhook=${encodeURIComponent(input().webhookUrl)}`,
    rawBody: JSON.stringify({ video_url: input().sourceVideoUrl, image_url: input().imageUrl, resolution: site.video.resolution }),
    authIdentity: `FAL_KEY:sha256:${await sha256Hex('fixture-secret')}`, idempotencyKey: null, continuationBody: null })
  expect(JSON.stringify(plan)).not.toContain('fixture-secret')
})

it.each([
  { provider: 'yir' }, { stage: 'scene' }, { schemaVersion: 2 }, { authIdentity: 'OTHER' },
  { idempotencyKey: '' }, { continuationBody: '{}' }, { endpoint: 'http://queue.fal.run/model' },
  { endpoint: 'https://attacker.example/model?fal_webhook=a' },
  { endpoint: 'https://user:password@queue.fal.run/model?fal_webhook=a' },
  { endpoint: 'https://queue.fal.run/model?fal_webhook=a&fal_webhook=b' },
  { endpoint: 'https://queue.fal.run/model?fal_webhook=a&extra=b' }, { rawBody: '{}' },
  { rawBody: '{"video_url":"v","image_url":"i","resolution":1}' },
])('损坏计划在运输前拒绝：%j', async change => {
  const transport = vi.fn<typeof fetch>()
  const provider = createFalProvider(env, transport)
  const plan = await provider.prepareInitial(input())
  // 持久损坏由运行时边界检查；不把强制类型声明当作验证结果。
  Object.assign(plan, change)
  await expect(provider.executeInitial(plan)).rejects.toThrow()
  expect(transport).not.toHaveBeenCalled()
})

it('网络原Error及解析原Error与堆栈保持，不产生假收据', async () => {
  const failure = new Error('native-transport-failure')
  const provider = createFalProvider(env, async () => { throw failure })
  await expect(provider.executeInitial(await provider.prepareInitial(input()))).rejects.toBe(failure)
  expect(failure.stack).toContain('native-transport-failure')
  const parseFailure = new SyntaxError('native-json-failure')
  const response = new Response('{}')
  vi.spyOn(response, 'json').mockRejectedValue(parseFailure)
  const parser = createFalProvider(env, async () => response)
  await expect(parser.executeInitial(await parser.prepareInitial(input()))).rejects.toBe(parseFailure)
})

it('轮换凭据拒绝旧冻结计划，不自动换账号POST；同凭据的新实例可执行', async () => {
  const plan = await createFalProvider(env).prepareInitial(input())
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ request_id: 'accepted', status_url: 'status', response_url: 'result' }))
  await expect(createFalProvider({ FAL_KEY: 'rotated-fixture' }, transport).executeInitial(plan)).rejects.toThrow('credential identity changed')
  expect(transport).not.toHaveBeenCalled()
  await createFalProvider(env, transport).executeInitial(plan)
  expect(transport).toHaveBeenCalledTimes(1)
})
