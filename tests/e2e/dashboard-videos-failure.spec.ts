import { expect, test, type APIRequestContext } from '@playwright/test'
import { buyPackage, content, devLogin, json, post, uniqueEmail, uploadPhoto } from './helpers'

type Generation = { id: string; status: string; videoUrl: string | null }

// 实际生成、扣费和 mock 完成落库；只在故障窗口控制浏览器 HTTP 响应。
async function seedVideos(request: APIRequestContext) {
  await devLogin(request, uniqueEmail('videos-failure'))
  await buyPackage(request, 'starter')
  const start = async () => {
    const { upload } = await json<{ upload: { id: string } }>(uploadPhoto(request), 201)
    return (await json<{ generation: Generation }>(post(request, '/api/generations', {
      uploadId: upload.id, durationId: 'short', mockOutcome: 'hang',
    }), 201)).generation.id
  }
  const finished = await start()
  await expect.poll(async () => (await json<{ generation: Generation }>(request.get(`/api/generations/${finished}`))).generation.status,
    { timeout: 30_000, intervals: [500] }).toBe('processing')
  await json(post(request, '/api/dev/mock-finish', { generationId: finished, polls: 1 }))
  await start()
  return finished
}

test('视频列表首次读取失败：显示故障而非空列表，重试恢复', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('videos-first-error'))
  await page.route('**/api/generations', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await page.goto('/dashboard')
  await expect(page.getByTestId('videos-failure')).toContainText(content.en.common.loadFailed)
  await expect(page.getByText(content.en.dashboard.empty, { exact: true })).toHaveCount(0)
  await page.unroute('**/api/generations')
  await page.getByTestId('videos-failure').getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('videos-failure')).toHaveCount(0)
  await expect(page.getByText(content.en.dashboard.empty, { exact: true })).toBeVisible()
})

test('视频列表刷新失败：保留旧卡片并暂停变更，重试恢复', async ({ page }) => {
  await seedVideos(page.request)
  await page.goto('/dashboard')
  await expect(page.getByTestId('video-item')).toHaveCount(2)
  await page.route('**/api/generations', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await expect(page.getByTestId('videos-failure')).toContainText(content.en.common.refreshFailed)
  await expect(page.getByTestId('video-item')).toHaveCount(2)
  const remove = page.getByTestId('video-item').and(page.locator('[data-status="succeeded"]'))
    .getByRole('button', { name: content.en.dashboard.delete, exact: true }).first()
  await expect(remove).toBeDisabled()
  await page.unroute('**/api/generations')
  await page.getByTestId('videos-failure').getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('videos-failure')).toHaveCount(0)
  await expect(page.getByTestId('video-item')).toHaveCount(2)
  await expect(remove).toBeEnabled()
})

// 在途列表读取与截帧媒体由真实页面发起，保持同一个 Provider 和页面。
test('视频页同页切换账号：旧列表清空，旧截帧不能向新账号提交分享', async ({ page }) => {
  const finished = await seedVideos(page.request)
  await page.goto('/dashboard')
  await expect(page.getByTestId('video-item')).toHaveCount(2)
  const holds: Array<() => void> = []
  await page.route('**/api/generations', async route => {
    const response = await route.fetch()
    const data = await response.json()
    if (holds.length >= 1) return route.fulfill({ response })
    await new Promise<void>(resolve => { holds.push(resolve) })
    await route.fulfill({ response, json: { ...data,
      generations: data.generations.map((g: Generation) => ({ ...g, status: 'succeeded' })) } })
  })
  let releaseMedia!: () => void
  let mediaStarted = false
  const mediaHold = new Promise<void>(resolve => { releaseMedia = resolve })
  await page.route(`**/api/generations/${finished}/video*`, async route => {
    const response = await route.fetch()
    mediaStarted = true
    await mediaHold
    await route.fulfill({ response })
  })
  let sharePosts = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname === `/api/generations/${finished}/share` && request.method() === 'POST') sharePosts++
  })
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      return encode.call(this, blob => {
        callback(blob)
        queueMicrotask(() => { (window as unknown as { posterEncoded: boolean }).posterEncoded = true })
      }, ...args)
    }
  })
  page.once('dialog', dialog => dialog.accept())
  await page.getByTestId('share-button').click()
  await expect.poll(() => mediaStarted).toBe(true)
  await expect.poll(() => holds.length).toBe(1)
  const nextEmail = uniqueEmail('videos-next')
  await devLogin(page.request, nextEmail)
  holds[0]!()
  await page.getByTestId('account-menu').first().click()
  await expect(page.getByRole('banner').getByText(nextEmail, { exact: true })).toBeVisible()
  await expect(page.getByTestId('video-item')).toHaveCount(0)
  await expect(page.getByText(content.en.dashboard.empty, { exact: true })).toBeVisible()
  releaseMedia()
  // 确认真实截帧编码已经完成，随后才检查旧异步链没有提交分享。
  await expect.poll(() => page.evaluate(() => (window as unknown as { posterEncoded?: boolean }).posterEncoded)).toBe(true)
  await expect(page.getByTestId('video-item')).toHaveCount(0)
  expect(sharePosts).toBe(0)
})
