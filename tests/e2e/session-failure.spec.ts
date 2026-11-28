import { expect, test } from '@playwright/test'
import { PHOTO, buyPackage, content, devLogin, uniqueEmail } from './helpers'

// 故障替身只改变HTTP响应，真实页面、Provider和重试仍走产品入口。
test('首次会话协议或依赖故障：中英文显示失败，重试恢复而非冒充未登录', async ({ page }) => {
  for (const locale of ['en', 'zh'] as const) {
    const c = content[locale]
    const path = locale === 'zh' ? '/zh/dashboard' : '/dashboard'
    await page.route('**/api/me', route => route.fulfill(locale === 'en'
      ? { status: 200, contentType: 'application/json', body: '{invalid' }
      : { status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
    await page.goto(path)
    await expect(page.getByTestId('session-failure')).toContainText(c.common.loadFailed)
    await expect(page.getByTestId('nav-session-failure').first()).toBeVisible()
    await expect(page.getByTestId('nav-sign-in')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    if (locale === 'en') await expect(page.getByTestId('session-failure')).toContainText(c.errors.invalid_response!)
    await page.unroute('**/api/me')
    await page.getByTestId('session-failure').getByRole('button', { name: c.common.retry }).click()
    await expect(page.getByTestId('session-failure')).toHaveCount(0)
    await expect(page.getByTestId('nav-sign-in').first()).toBeVisible()
  }
})

test('登出请求失败：显示错误并保留当前身份，恢复后才退出', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('logout-failure'))
  await page.goto('/dashboard')
  await page.getByTestId('account-menu').first().click()
  await page.route('**/api/auth/logout', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await page.getByRole('button', { name: content.en.nav.signOut }).click()
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.getByRole('button', { name: content.en.nav.signOut })).toBeEnabled()
  await expect(page.getByText(content.en.errors.internal_error!, { exact: true })).toBeVisible()
  await page.unroute('**/api/auth/logout')
  await page.getByRole('button', { name: content.en.nav.signOut }).click()
  await expect(page.getByTestId('nav-sign-in').first()).toBeVisible()
  await expect(page).toHaveURL(/\/$/)
})

// 反例：生成结束后的普通余额刷新不能被当作重新登录，导致成功退出失效。
test('生成余额刷新与退出并发：成功退出清除界面身份并完成导航', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('logout-balance-race'))
  await buyPackage(page.request, 'starter')
  await page.goto('/')
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await page.getByTestId('duration-short').click()
  await page.getByTestId('consent').check()
  let releaseGeneration!: () => void, generationStarted!: () => void
  const generationReady = new Promise<void>(resolve => { generationStarted = resolve })
  const generationRelease = new Promise<void>(resolve => { releaseGeneration = resolve })
  let releaseLogout!: () => void, logoutStarted!: () => void
  const logoutReady = new Promise<void>(resolve => { logoutStarted = resolve })
  const logoutRelease = new Promise<void>(resolve => { releaseLogout = resolve })
  await page.route('**/api/generations', async route => {
    if (route.request().method() !== 'POST') return route.continue()
    const response = await route.fetch()
    expect(response.status()).toBe(201)
    generationStarted()
    await generationRelease
    await route.fulfill({ response })
  })
  await page.route('**/api/auth/logout', async route => {
    logoutStarted()
    await logoutRelease
    await route.continue()
  })
  try {
    await page.getByTestId('generate').click()
    await generationReady
    await page.getByTestId('account-menu').first().click()
    await page.getByRole('button', { name: content.en.nav.signOut }).click()
    await logoutReady
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/me' && response.status() === 200)
    releaseGeneration()
    await refreshed
    releaseLogout()
    await expect(page.getByTestId('nav-sign-in').first()).toBeVisible()
    await expect(page.getByTestId('account-menu')).toHaveCount(0)
    await expect(page).toHaveURL(/\/$/)
    const actual = await (await page.request.get('/api/me')).json()
    expect(actual.user).toBeNull()
  } finally { releaseGeneration(); releaseLogout() }
})
