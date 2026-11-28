import { expect, test } from '@playwright/test'
import { PHOTO, buyPackage, content, devLogin, uniqueEmail } from './helpers'

// 真实生成和 Provider 刷新走产品入口，HTTP 替身只注入依赖失败。
test('生成后会话刷新失败：保留结果并暂停上传提交，重试恢复且无未处理异常', async ({ page }) => {
  const unhandled: string[] = []
  page.on('pageerror', error => unhandled.push(error.message))
  await devLogin(page.request, uniqueEmail('generator-stale'))
  await buyPackage(page.request, 'starter')
  await page.goto('/')
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await page.getByTestId('duration-short').click()
  await page.getByTestId('consent').check()
  await expect(page.getByTestId('generate')).toBeEnabled()
  await page.route('**/api/me', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await page.getByTestId('generate').click()
  await expect(page.getByTestId('session-failure')).toContainText(content.en.common.refreshFailed)
  await expect(page.getByTestId('generation-status')).toBeVisible()
  await expect(page.getByTestId('photo-input')).toBeDisabled()
  await expect(page.getByTestId('generate')).toBeDisabled()
  expect(unhandled).toEqual([])

  await page.unroute('**/api/me')
  await page.getByTestId('session-failure').getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('session-failure')).toHaveCount(0)
  await expect(page.getByTestId('generation-status')).toBeVisible()
  await expect(page.getByTestId('photo-input')).toBeEnabled()
  expect(unhandled).toEqual([])
})

// 保持同一页面和 Provider：迟到轮询触发真实 /me 读到新 cookie 身份，不能靠重导航清数据。
test('同页账号切换：清除旧照片与任务，迟到上传不能恢复旧账号内容', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('generator-owner'))
  await buyPackage(page.request, 'starter')
  await page.goto('/')
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await page.getByTestId('duration-short').click()
  await page.getByTestId('consent').check()
  await expect(page.getByTestId('generate')).toBeEnabled()
  let releasePoll!: () => void
  let pollStarted!: () => void
  const pollReady = new Promise<void>(resolve => { pollStarted = resolve })
  const pollRelease = new Promise<void>(resolve => { releasePoll = resolve })
  await page.route('**/api/generations/*', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const data = await response.json()
    // 仅把实际任务的轮询呈现为终态；服务端任务编号与创建仍来自真实生成。
    pollStarted()
    await pollRelease
    await route.fulfill({ response, json: { ...data, generation: { ...data.generation, status: 'succeeded' } } })
  })
  await page.getByTestId('generate').click()
  await pollReady

  let releaseUpload!: () => void
  let uploadStarted!: () => void
  const uploadReady = new Promise<void>(resolve => { uploadStarted = resolve })
  const uploadRelease = new Promise<void>(resolve => { releaseUpload = resolve })
  await page.route('**/api/uploads', async route => {
    const response = await route.fetch()
    uploadStarted()
    await uploadRelease
    await route.fulfill({ response })
  })
  // 文件 input 只用于制造已在途请求；程序选择不绕过服务端认证。
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await uploadReady
  const nextEmail = uniqueEmail('generator-next')
  await devLogin(page.request, nextEmail)
  const switched = page.waitForResponse(response => new URL(response.url()).pathname === '/api/me' && response.status() === 200)
  releasePoll()
  await switched
  await page.getByTestId('account-menu').first().click()
  await expect(page.getByText(nextEmail, { exact: true })).toBeVisible()
  await expect(page.getByTestId('generation-status')).toHaveCount(0)
  const preview = page.getByTestId('generator').locator('img')
  await expect(preview).toHaveCount(0)
  const uploadFinished = page.waitForResponse(response => new URL(response.url()).pathname === '/api/uploads')
  releaseUpload()
  await uploadFinished
  await expect(preview).toHaveCount(0)
  await expect(page.getByTestId('generation-status')).toHaveCount(0)
})
