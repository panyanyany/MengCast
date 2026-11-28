import { expect, test } from '@playwright/test'
import { site } from '#/config/site'
import type { Order } from '#/shared/contracts'
import { buyPackage, content, devLogin, json, uniqueEmail } from './helpers'

test('账单首次读取失败：显示故障而非空账单，重试恢复', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('billing-first-error'))
  await page.route('**/api/orders*', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await page.goto('/dashboard/billing')
  await expect(page.getByTestId('billing-failure').first()).toContainText(content.en.common.loadFailed)
  await expect(page.getByText(content.en.billing.noOrders, { exact: true })).toHaveCount(0)
  await page.unroute('**/api/orders*')
  await page.getByTestId('billing-failure').first().getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('billing-failure')).toHaveCount(0)
  await expect(page.getByText(content.en.billing.noOrders, { exact: true })).toBeVisible()
})

// 仅分页传输使用明确 HTTP fixture；真实订单提供完整公开结构，不冒称创建了 51 笔付款。
test('账单第二页失败：保留已加载页，重试追加且不重复第一页', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('billing-page-error'))
  await buyPackage(page.request, 'starter')
  const actual = (await json<{ orders: Order[] }>(page.request.get('/api/orders'))).orders[0]!
  const first = Array.from({ length: 50 }, (_, index) => ({ ...actual, id: `fixture-order-${index}` }))
  let failSecond = true
  await page.route('**/api/orders*', route => {
    const second = new URL(route.request().url()).searchParams.get('page') === '2'
    if (second && failSecond) return route.fulfill({ status: 503,
      contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' })
    return route.fulfill({ json: { orders: second ? [{ ...actual, id: 'fixture-order-50' }] : first } })
  })
  await page.goto('/dashboard/billing')
  const rows = page.getByTestId('orders-table').locator('tbody tr')
  await expect(rows).toHaveCount(50)
  await page.getByTestId('orders-load-more').click()
  await expect(page.getByTestId('billing-failure').first()).toContainText(content.en.common.refreshFailed)
  await expect(rows).toHaveCount(50)
  failSecond = false
  await page.getByTestId('billing-failure').first().getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('billing-failure')).toHaveCount(0)
  await expect(rows).toHaveCount(51)
  await expect(page.getByTestId('order-details-fixture-order-0')).toHaveCount(1)
  await expect(page.getByTestId('order-details-fixture-order-50')).toBeVisible()
})

test('订阅取消失败：保留续费状态，接口恢复后才显示已取消续费', async ({ page }) => {
  test.skip(!site.subscriptionsEnabled || !site.plans.some(plan => plan.id === 'monthly'), '站点未开放 monthly 订阅')
  await devLogin(page.request, uniqueEmail('billing-subscription-error'))
  await buyPackage(page.request, 'monthly')
  await page.goto('/dashboard/billing')
  await expect(page.getByTestId('subscription-renews')).toBeVisible()
  await page.route('**/api/subscription/cancel', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  page.once('dialog', dialog => dialog.accept())
  await page.getByTestId('subscription-cancel').click()
  await expect(page.getByTestId('subscription-card')).toHaveAttribute('data-status', 'active')
  await expect(page.getByTestId('subscription-renews')).toBeVisible()
  await expect(page.getByTestId('subscription-ends')).toHaveCount(0)
  await expect(page.getByTestId('subscription-card').getByRole('alert')).toBeVisible()
  await page.unroute('**/api/subscription/cancel')
  page.once('dialog', dialog => dialog.accept())
  await page.getByTestId('subscription-cancel').click()
  await expect(page.getByTestId('subscription-ends')).toBeVisible()
})

// 身份读取失败不能被私人页面守卫误报为匿名，即使全站也已有故障横幅。
test('账单会话首次失败：守卫显示故障而非要求登录，重试恢复真实账单', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('billing-session-error'))
  await page.route('**/api/me', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  await page.goto('/dashboard/billing')
  await expect(page.getByTestId('dashboard-session-failure')).toContainText(content.en.common.loadFailed)
  await expect(page.getByText(content.en.common.signInRequired, { exact: true })).toHaveCount(0)
  await page.unroute('**/api/me')
  await page.getByTestId('dashboard-session-failure').getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('dashboard-session-failure')).toHaveCount(0)
  await expect(page.getByText(content.en.billing.noOrders, { exact: true })).toBeVisible()
})
