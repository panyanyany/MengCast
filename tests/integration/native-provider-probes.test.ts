import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { sellingPlans, site } from '../../src/config/site'
import { createProviderProbes } from '../../src/server/probes'
import { createWaffoProvider } from '../../src/server/payments/waffo'
import { STRIPE_API_VERSION } from '../../src/server/payments/stripe'
import type { ProviderProbeConfiguration } from '../../src/server/provider-probe-config'

const items = [...site.packages, ...sellingPlans]
const products = Object.fromEntries(items.map(item => [item.id, `price_${item.id}`]))
const configuration: ProviderProbeConfiguration = { APP_ENV: 'development', PAYMENT_PROVIDER: 'dodo',
  DODO_API_KEY: 'local-dodo-key', DODO_PRODUCTS: JSON.stringify(products), STRIPE_SECRET_KEY: 'local-stripe-key',
  STRIPE_PRODUCTS: JSON.stringify(products), VIDEO_PROVIDER: 'fal', FAL_KEY: 'local-fal-key',
  MODERATION_PROVIDER: 'openai', OPENAI_API_KEY: 'local-openai-key' }

/** 本机服务真实返回商品与余额；显式投影只接受已登记的只读服务商地址。 */
async function setup() {
  let mode = 'normal', status = 200, requests = 0, parseError: unknown
  let received: { method?: string; authorization?: string; version?: string }
  const server = createServer((request, response) => {
    requests++
    received = { method: request.method, authorization: request.headers.authorization,
      version: String(request.headers['stripe-version'] ?? '') }
    const path = new URL(request.url!, 'http://localhost').pathname
    const pack = items.find(item => `price_${item.id}` === decodeURIComponent(path.split('/').at(-1)!))
    let body: unknown = {}
    if (pack && path.startsWith('/products/')) body = { price: { price: pack.priceCents, currency: pack.currency } }
    if (pack && path.startsWith('/v1/prices/')) {
      const plan = sellingPlans.find(item => item.id === pack.id)
      body = { unit_amount: pack.priceCents, currency: pack.currency, active: true,
        type: plan ? 'recurring' : 'one_time', recurring: plan ? { interval: plan.interval, interval_count: 1 } : null }
    }
    if (path === '/v1/account/billing') body = { credits: { current_balance: 1000, currency: 'USD' } }
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(mode === 'broken' ? '{' : JSON.stringify(mode === 'unknown' ? {} : body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本机探测HTTP未监听TCP端口')
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const allowed = (url.origin === 'https://test.dodopayments.com' && url.pathname.startsWith('/products/'))
      || (url.origin === 'https://api.stripe.com' && url.pathname.startsWith('/v1/prices/'))
      || (url.origin === 'https://api.fal.ai' && url.pathname === '/v1/account/billing' && url.search === '?expand=credits')
      || (url.origin === 'https://api.openai.com' && url.pathname === '/v1/models/omni-moderation-latest')
    expect(allowed).toBe(true)
    const response = await fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init)
    const key = url.hostname === 'test.dodopayments.com' ? 'local-dodo-key'
      : url.hostname === 'api.stripe.com' ? 'local-stripe-key' : url.hostname === 'api.fal.ai' ? 'local-fal-key' : 'local-openai-key'
    expect(received).toEqual({ method: 'GET', authorization: `${url.hostname === 'api.fal.ai' ? 'Key' : 'Bearer'} ${key}`,
      version: url.hostname === 'api.stripe.com' ? STRIPE_API_VERSION : '' })
    const parse = response.json.bind(response)
    response.json = async () => { try { return await parse() } catch (error) { parseError = error; throw error } }
    return response
  }
  // 真实Waffo实例保留签名查单；本叶只验证其缺密钥门禁，不冒签名成功协议。
  const build = (config = configuration) => createProviderProbes(config, () => createWaffoProvider(config), transport)
  return { build, transport, get requests() { return requests }, get parseError() { return parseError },
    respond(nextMode: string, nextStatus = 200) { mode = nextMode; status = nextStatus },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) },
  }
}

it('普通配置实际探测Dodo与Stripe商品、fal余额及OpenAI只读模型；不建收银台或生成任务', async () => {
  const f = await setup()
  try {
    expect(items.length).toBeGreaterThan(0)
    const probes = f.build()
    expect(await probes.providers.payment('')).toMatchObject({ status: 'ok' })
    expect(await probes.providers.payment('stripe')).toMatchObject({ status: 'ok' })
    expect(await probes.providers.video()).toMatchObject({ status: 'ok' })
    expect(await probes.providers.moderation()).toMatchObject({ status: 'ok' })
    expect(f.requests).toBe(items.length * 2 + 2)
    expect(probes.labels).toEqual({ payment: 'dodo', video: 'fal', moderation: 'openai' })
  } finally { await f.close() }
})

for (const provider of ['dodo', 'stripe']) {
  it(`${provider}坏JSON抛出真实原SyntaxError；有效未知价格仅warn，鉴权失败为fail`, async () => {
    const f = await setup()
    try {
      f.respond('broken')
      let observed: unknown
      try { await f.build().providers.payment(provider) } catch (error) { observed = error }
      expect(observed).toBeInstanceOf(SyntaxError)
      expect(observed).toBe(f.parseError)
      if (!(observed instanceof Error) || !(f.parseError instanceof Error)) throw new Error('缺少原JSON异常')
      expect(observed.stack).toBe(f.parseError.stack)
      f.respond('unknown')
      // Stripe未知type仍是原业务fail；Dodo未知价格是原warn，不能统一伪装成功。
      expect(await f.build().providers.payment(provider)).toMatchObject({ status: provider === 'stripe' ? 'fail' : 'warn' })
      f.respond('broken', 401)
      expect(await f.build().providers.payment(provider)).toMatchObject({ status: 'fail' })
    } finally { await f.close() }
  })
}

it('mock/none与缺密钥保持原门禁，真实Waffo缺密钥不发HTTP；生产拒绝mock', async () => {
  const f = await setup()
  try {
    const probes = f.build({ APP_ENV: 'development', PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' })
    expect(await probes.providers.payment('')).toMatchObject({ status: 'ok' })
    expect(await probes.providers.video()).toMatchObject({ status: 'ok' })
    expect(await probes.providers.moderation()).toMatchObject({ status: 'skipped' })
    expect(await f.build({ ...configuration, OPENAI_API_KEY: '' }).providers.moderation()).toMatchObject({ status: 'fail' })
    await expect(f.build().providers.payment('waffo')).rejects.toThrow('Waffo credentials missing')
    await expect(f.build({ ...configuration, APP_ENV: 'production', PAYMENT_PROVIDER: 'mock' }).providers.payment('')).rejects.toThrow('Unsupported PAYMENT_PROVIDER')
    expect(f.requests).toBe(0)
  } finally { await f.close() }
})

it('明确传输错误原对象及堆栈向上传递，不伪装成未配置', async () => {
  const original = new Error('本机探测传输失败')
  const transport: typeof fetch = async () => { throw original }
  const probes = createProviderProbes(configuration, () => createWaffoProvider(configuration), transport)
  await expect(probes.providers.payment('dodo')).rejects.toBe(original)
  await expect(probes.providers.moderation()).rejects.toBe(original)
  expect(original.stack).toContain('本机探测传输失败')
})
