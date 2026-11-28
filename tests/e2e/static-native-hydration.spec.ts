import { readFile } from 'node:fs/promises'
import { test, expect, type BrowserContext } from '@playwright/test'
import { site } from '../../src/config/site'
import { en } from '../../src/content/en'
import { zh } from '../../src/content/zh'
import { openStaticBrowserFixture } from './static-browser-fixture'

let fixture: Awaited<ReturnType<typeof openStaticBrowserFixture>>
const content = en(site)
test.beforeAll(async () => { test.setTimeout(250_000); fixture = await openStaticBrowserFixture({ google: true }) })
test.afterAll(async () => { await fixture?.close() })
// 只隔离外部SDK，不伪造账号、会话或API配置；真实Google身份联调另需凭据。
test.beforeEach(async ({ page }) => {
  await page.route('https://accounts.google.com/gsi/client', route => route.fulfill({ contentType: 'application/javascript',
    body: 'window.google={accounts:{id:{initialize(){},prompt(){},cancel(){},disableAutoSelect(){}}}}' }))
})

/** 登录走真实API并由浏览器上下文持有真实HttpOnly cookie，不能注入客户端用户对象。 */
async function login(context: BrowserContext, email: string) {
  const response = await context.request.post(fixture.apiOrigin + '/api/auth/dev-login', {
    headers: { Origin: fixture.siteOrigin }, data: { email },
  })
  expect(response.status(), await response.text()).toBe(200)
  return await response.json() as { user: { id: string; email: string } }
}

test('静态双来源公开页和私人深路径真实水合、CORS订单与reload', async ({ page, context }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const publicPage = await page.goto(fixture.siteOrigin + '/zh/pricing')
  expect(publicPage?.status()).toBe(200)
  expect(publicPage?.headers()['content-security-policy-report-only']).toContain('sha256-')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(page.getByRole('heading', { name: zh(site).pricing.title, exact: true })).toBeVisible()
  await login(context, 'native-owner@example.test')
  const checkout = await context.request.post(fixture.apiOrigin + '/api/checkout', {
    headers: { Origin: fixture.siteOrigin }, data: { packageId: site.packages[0]!.id, locale: 'en' },
  })
  expect(checkout.status(), await checkout.text()).toBe(200)
  const { orderId } = await checkout.json() as { orderId: string }
  const url = fixture.siteOrigin + `/dashboard/orders/${orderId}`
  const me = page.waitForResponse(response => response.url() === fixture.apiOrigin + '/api/me' && response.status() === 200)
  const deep = await page.goto(url)
  expect(deep?.status()).toBe(200); expect(deep?.headers()['x-robots-tag']).toBe('noindex, nofollow')
  expect((await me).headers()['access-control-allow-origin']).toBe(fixture.siteOrigin)
  await expect(page.getByText(orderId, { exact: true })).toBeVisible()
  await expect(page).toHaveURL(url)
  await page.reload(); await expect(page.getByText(orderId, { exact: true })).toBeVisible()
  expect(errors).toEqual([])
})

test('静态私壳首次会话503保原页，重试恢复真实身份而非匿名', async ({ page, context }) => {
  await login(context, 'native-recovery@example.test')
  let failed = true
  await page.route(fixture.apiOrigin + '/api/me', async route => {
    if (failed) { await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }); return }
    await route.continue()
  })
  const url = fixture.siteOrigin + '/dashboard'
  await page.goto(url)
  await expect(page.getByRole('button', { name: content.common.retry, exact: true }).first()).toBeVisible()
  expect(page.url()).toBe(url)
  failed = false
  const restored = page.waitForResponse(response => response.url() === fixture.apiOrigin + '/api/me' && response.status() === 200)
  await page.getByRole('button', { name: content.common.retry, exact: true }).first().click()
  expect((await restored).status()).toBe(200)
  await expect(page.getByRole('button', { name: content.common.retry, exact: true })).toHaveCount(0)
  expect(page.url()).toBe(url)
})

test('静态网站有限404及付款query脱敏不回通用SPA', async ({ request }) => {
  for (const path of ['/definitely-missing', '/api/me', '/v/not-an-id']) {
    const response = await request.get(fixture.siteOrigin + path)
    expect(response.status(), path).toBe(404)
  }
  const sanitized = await request.get(fixture.siteOrigin + '/checkout/success?order=known&token=private', { maxRedirects: 0 })
  expect(sanitized.status()).toBe(302); expect(sanitized.headers().location).toBe('/checkout/success?order=known')
  expect(sanitized.headers()['referrer-policy']).toBe('no-referrer')
  expect(fixture.errors).toEqual([])
})

test('静态中文订单与后台深路径reload，账号切换不显示旧订单', async ({ page, context }) => {
  await login(context, 'native-zh-owner@example.test')
  const checkout = await context.request.post(fixture.apiOrigin + '/api/checkout', {
    headers: { Origin: fixture.siteOrigin }, data: { packageId: site.packages[0]!.id, locale: 'zh' },
  })
  expect(checkout.status(), await checkout.text()).toBe(200)
  const { orderId } = await checkout.json() as { orderId: string }
  const url = fixture.siteOrigin + `/zh/dashboard/orders/${orderId}`
  await page.goto(url)
  await expect(page.getByTestId('order-detail-id')).toHaveText(orderId)
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await page.reload(); await expect(page.getByTestId('order-detail-id')).toHaveText(orderId)
  expect(page.url()).toBe(url)
  // 身份切换使用真实登录Cookie；旧订单必须在新账号接口中返回404。
  await login(context, 'native-other-owner@example.test')
  const denied = page.waitForResponse(response => response.url() === fixture.apiOrigin + `/api/orders/${orderId}` && response.status() === 404)
  await page.reload(); expect((await denied).status()).toBe(404)
  await expect(page.getByTestId('order-detail-id')).toHaveCount(0)
  await expect(page.getByTestId('order-detail-error')).toBeVisible()
  await login(context, 'native-admin@example.test')
  const adminUrl = fixture.siteOrigin + '/admin/users'
  const response = await page.goto(adminUrl)
  expect(response?.status()).toBe(200); expect(response?.headers()['x-robots-tag']).toBe('noindex, nofollow')
  await expect(page.getByRole('heading', { name: '用户', exact: true })).toBeVisible()
  await expect(page.getByText('native-zh-owner@example.test', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('native-zh-owner@example.test', { exact: true })).toBeVisible()
  expect(page.url()).toBe(adminUrl)
})


/** 真实登录Cookie、数据库成片、对象存储视频及Canvas；不拦截成功API结果。 */
test('双来源成片播放下载与凭据截帧分享使用正确地址', async ({ page, context }) => {
  const { user } = await login(context, 'native-video-owner@example.test')
  const id = 'native-browser-output', key = `outputs/${id}.mp4`, now = new Date().toISOString()
  const bytes = await readFile('seed/templates/neon-shuffle-v1-6s.mp4')
  await fixture.seedOutput({ id, userId: user.id, key, bytes, now })
  await page.goto(fixture.siteOrigin + '/dashboard')
  const video = page.locator('video').first(), videoUrl = fixture.apiOrigin + `/api/generations/${id}/video`
  await expect(video).toHaveAttribute('src', videoUrl)
  await expect(page.getByRole('link', { name: content.dashboard.download, exact: true })).toHaveAttribute('href', videoUrl + '?download=1')
  // 所选API读会话后返回媒体；截帧必须通过凭据CORS而非污染Canvas后静默放弃。
  await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2)
  page.once('dialog', dialog => dialog.accept())
  const submitted = page.waitForRequest(request => request.url() === fixture.apiOrigin + `/api/generations/${id}/share` && request.method() === 'POST')
  await page.getByRole('button', { name: content.dashboard.share, exact: true }).click()
  const request = await submitted
  expect(request.headers()['content-type']).toBe('image/jpeg')
  await expect(page.getByTestId('share-link')).toHaveAttribute('href', new RegExp(`^${fixture.siteOrigin}/v/`))
  // Blob请求体可能不出现在浏览器抓包中，直接核对真实后端写入的对象字节。
  const poster = await fixture.readPoster(user.id, id)
  expect(Array.from(poster?.subarray(0, 3) ?? [])).toEqual([0xff, 0xd8, 0xff])
})

/** 真实浏览器全局异常触发诊断，不把付款query或错误发给静态网站。 */
test('双来源错误上报实际到API且页面query脱敏', async ({ page }) => {
  const requests: string[] = []
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/client-error') requests.push(request.url()) })
  const hydrated = page.waitForResponse(response => response.url() === fixture.apiOrigin + '/api/me' && response.status() === 200)
  await page.goto(fixture.siteOrigin + '/pricing?order=private-order&token=private-token')
  await hydrated
  await expect(page.getByTestId('nav-sign-in').first()).toBeVisible()
  const report = page.waitForRequest(request => request.url() === fixture.apiOrigin + '/api/client-error')
  await page.evaluate(() => { setTimeout(() => { throw new Error('native-browser-diagnostic') }, 0) })
  const request = await report, body = request.postDataJSON()
  expect(body.page).toBe(fixture.siteOrigin + '/pricing')
  expect(body.message).toContain('native-browser-diagnostic')
  expect(requests.every(url => url === fixture.apiOrigin + '/api/client-error')).toBe(true)
})


/** 真实公开配置、API表单、HttpOnly上下文与订单，不把归因混进OAuth URL。 */
test('双来源登录表单与显式归因保网站Cookie边界', async ({ page, context }) => {
  const visited = page.waitForResponse(response => response.url() === fixture.apiOrigin + '/api/t/visit' && response.status() === 204)
  await page.goto(fixture.siteOrigin + '/pricing?utm_source=browser-channel&utm_medium=email&utm_campaign=paired')
  await visited
  await page.goto(fixture.siteOrigin + '/sign-in?redirect=%2Fdashboard')
  const link = page.getByRole('link', { name: content.signIn.google, exact: true })
  await expect(link).toHaveAttribute('href', fixture.apiOrigin + '/api/auth/google/start?redirect=%2Fdashboard')
  const signal = await page.evaluate(() => document.cookie.match(/(?:^|;\s*)vt_attr=([^;]+)/)?.[1])
  expect(signal).toBeTruthy()
  // Playwright不拦截重定向链的后续请求；核对真实API的302后隔离外部导航。
  // 保留真实Set-Cookie，不模拟Google登录成功或兑换身份。
  await page.route(fixture.apiOrigin + '/api/auth/google/start?**', async route => {
    const response = await route.fetch({ maxRedirects: 0 })
    expect(response.status()).toBe(302)
    expect(new URL(response.headers().location!).origin).toBe('https://accounts.google.com')
    await route.fulfill({ response, status: 200, body: 'Isolated external OAuth boundary' })
  })
  const submitted = page.waitForRequest(request => request.url().startsWith(fixture.apiOrigin + '/api/auth/google/start') && request.method() === 'POST')
  await link.click()
  const request = await submitted
  expect(new URL(request.url()).searchParams.has('attribution')).toBe(false)
  expect(new URLSearchParams(request.postData() ?? '').get('attribution')).toBe(signal)
  await expect(page).toHaveURL(new RegExp('^' + fixture.apiOrigin + '/api/auth/google/start'))
  const cookie = (await context.cookies(fixture.apiOrigin + '/api/auth/google/callback')).find(value => value.name === 'oauth_attr')
  expect(cookie).toMatchObject({ value: signal, httpOnly: true, path: '/api/auth/google' })
  expect(cookie?.domain).toBe('127.0.0.1')
  const user = await login(context, 'native-attribution@example.test')
  await page.goto(fixture.siteOrigin + '/pricing')
  const checkout = page.waitForResponse(response => response.url() === fixture.apiOrigin + '/api/checkout' && response.status() === 200)
  await page.getByTestId(`buy-${site.packages[0]!.id}`).click()
  const response = await checkout
  expect((await response.request().allHeaders())['x-vt-attribution']).toBe(signal)
  expect(await fixture.orderAttribution(user.user.id))
    .toEqual([{ source: 'browser-channel', medium: 'email', campaign: 'paired' }])
})
