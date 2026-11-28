import { expect, test } from '@playwright/test'
import { ORIGIN, content, credits, devLogin, json, post, uniqueEmail } from './helpers'

// 邀请功能可能关闭，但依赖故障始终必须可见，不能冒充正常关闭。
test('账户设置邀请读取故障：明确提示并可原页重试', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('settings-referral-error'))
  let unavailable = true
  await page.route('**/api/referral', route => unavailable
    ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/dashboard/settings')
  const failure = page.getByTestId('referral-failure')
  await expect(failure).toContainText(content.en.common.loadFailed)
  unavailable = false
  const response = page.waitForResponse(r => r.url().endsWith('/api/referral') && r.status() === 200)
  await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
  const actual = await (await response).json() as { enabled: boolean }
  await expect(failure).toHaveCount(0)
  await expect(page.getByTestId('referral-card')).toHaveCount(actual.enabled ? 1 : 0)
})

test('账户设置退出失败：保留身份和输入，接口恢复后才退出', async ({ page }) => {
  const user = await devLogin(page.request, uniqueEmail('settings-logout-error'))
  let unavailable = true
  await page.route('**/api/auth/logout', route => unavailable
    ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/dashboard/settings')
  await page.getByTestId('delete-confirm').fill('DELETE')
  const signOut = page.getByRole('button', { name: content.en.settings.signOut, exact: true })
  await signOut.click()
  await expect(page.getByTestId('settings-action-failure')).toBeVisible()
  await expect(page.getByTestId('delete-confirm')).toHaveValue('DELETE')
  expect((await json<{ user: { id: string } }>(page.request.get('/api/me'))).user.id).toBe(user.id)
  unavailable = false
  await signOut.click()
  await expect(page).toHaveURL('/')
  expect((await json<{ user: null }>(page.request.get('/api/me'))).user).toBeNull()
})

// 后台及用户兑换都是实际业务路径；只有余额读取的第二个/me返回故障。
test('账户设置兑换已成功：余额刷新故障不显示兑换失败并暂停变更', async ({ page, playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(admin, 'admin@example.com')
    const { codes } = await json<{ codes: string[] }>(post(admin, '/api/admin/redeem-codes', {
      credits: 7, count: 1, maxUses: 1, note: 'settings-failure',
    }), 201)
    await devLogin(page.request, uniqueEmail('settings-redeem-refresh'))
    const balance = await credits(page.request)
    let reads = 0, unavailable = true
    await page.route('**/api/me', route => ++reads > 1 && unavailable
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto('/dashboard/settings')
    await page.getByTestId('delete-confirm').fill('DELETE')
    await page.getByTestId('redeem-code').fill(codes[0]!)
    await page.getByTestId('redeem-submit').click()
    await expect(page.getByTestId('redeem-success')).toBeVisible()
    const failure = page.getByTestId('session-failure')
    await expect(failure).toBeVisible()
    const redeem = page.locator('section').filter({ has: page.getByTestId('redeem-code') })
    await expect(redeem.getByText(content.en.errors.internal_error!, { exact: true })).toHaveCount(0)
    expect(await credits(page.request)).toBe(balance + 7)
    await expect(page.getByTestId('delete-confirm')).toHaveValue('DELETE')
    await expect(page.getByTestId('delete-account')).toBeDisabled()
    await expect(page.getByTestId('redeem-submit')).toBeDisabled()
    await expect(page.getByTestId('export-data')).toBeDisabled()
    unavailable = false
    await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
    await expect(failure).toHaveCount(0)
    await expect(page.getByTestId('delete-account')).toBeEnabled()
    await expect(page.getByTestId('redeem-success')).toBeVisible()
    expect(await credits(page.request)).toBe(balance + 7)
  } finally { await admin.dispose() }
})
