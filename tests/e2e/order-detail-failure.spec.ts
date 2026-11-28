import { expect, test } from '@playwright/test'
import { buyPackage, content, devLogin, uniqueEmail } from './helpers'

// 本机仅替换订单读取的故障响应；订单与付款均由既有 mock 支付业务路径建立。
test('订单详情首次读取故障：可原页重试恢复真实凭证', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('order-detail-failure'))
  const orderId = await buyPackage(page.request, 'starter')
  const path = `/api/orders/${orderId}`
  let unavailable = true
  await page.route(`**${path}`, async (route) => {
    if (unavailable) await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    else await route.continue()
  })
  await page.goto(`/dashboard/orders/${orderId}`)
  const failure = page.getByTestId('order-detail-error')
  await expect(failure).toBeVisible()
  await expect(page.getByTestId('order-detail')).toHaveCount(0)
  // 原组件只有返回链接，没有重试入口；此断言作为最近业务边界的实际 RED。
  const retry = failure.getByRole('button', { name: content.en.common.retry, exact: true })
  await expect(retry).toBeVisible()
  unavailable = false
  await retry.click()
  await expect(page.getByTestId('order-detail-id')).toHaveText(orderId)
  await expect(page.getByTestId('order-detail-paid')).toBeVisible()
  await expect(failure).toHaveCount(0)
})

// 预定义正常态的刷新入口；先前页面没有主动刷新，不能冒充已有可触发 stale 的 UI。
test('订单详情刷新故障：保留已加载凭证并暂停打印，重试恢复', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('order-detail-stale'))
  const orderId = await buyPackage(page.request, 'starter')
  let unavailable = false
  await page.route(`**/api/orders/${orderId}`, async (route) => {
    if (unavailable) await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    else await route.continue()
  })
  await page.goto(`/dashboard/orders/${orderId}`)
  await expect(page.getByTestId('order-detail-id')).toHaveText(orderId)
  const refresh = page.getByTestId('order-detail-refresh')
  unavailable = true
  await refresh.click()
  const failure = page.getByTestId('order-detail-error')
  await expect(failure).toContainText(content.en.common.staleData)
  await expect(page.getByTestId('order-detail-id')).toHaveText(orderId)
  await expect(page.getByTestId('order-detail-paid')).toBeVisible()
  await expect(page.getByRole('button', { name: content.en.billing.order.print, exact: true })).toBeDisabled()
  unavailable = false
  await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
  await expect(failure).toHaveCount(0)
  await expect(page.getByRole('button', { name: content.en.billing.order.print, exact: true })).toBeEnabled()
})
