import { expect, test } from '@playwright/test'
import { devLogin } from './helpers'

test('后台会话故障：不误报403，重新确认后恢复真实概览', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  let broken = true
  await page.route('**/api/me', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin')
  const notice = page.getByTestId('admin-session-unavailable')
  await expect(notice).toBeVisible()
  await expect(page.getByTestId('admin-denied')).toHaveCount(0)
  await expect(page.getByTestId('admin-stats')).toHaveCount(0)
  broken = false
  await notice.getByRole('button', { name: '重试会话' }).click()
  await expect(page.getByTestId('admin-stats')).toBeVisible()
})

test('后台查询权限拒绝：移除管理子树，重新确认后真实恢复', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  let broken = true
  await page.route('**/api/admin/stats', route => broken ? route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.continue())
  await page.goto('/admin')
  const denied = page.getByTestId('admin-denied')
  await expect(denied).toContainText('后台请求被拒绝')
  await expect(page.getByTestId('admin-stats')).toHaveCount(0)
  await expect(page.getByRole('link', { name: '经营报表', exact: true })).toHaveCount(0)
  broken = false
  await denied.getByRole('button', { name: '重新确认会话' }).click()
  await expect(page.getByTestId('admin-stats')).toBeVisible()
})

test('后台概览读取故障：显示错误而非空数据，原页重试读取真实统计', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  let broken = true
  await page.route('**/api/admin/stats', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin')
  const alert = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(alert).toBeVisible()
  await expect(page.getByTestId('admin-stats')).toHaveCount(0)
  await expect(alert.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false
  await alert.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId('admin-stats')).toBeVisible()
  await expect(alert).toHaveCount(0)
})
