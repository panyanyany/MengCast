import { expect, test } from '@playwright/test'
import { buyPackage, content, devLogin, json, post, uniqueEmail } from './helpers'

// 付款与积分均走真实mock业务，只替换订单读取的传输故障。
test('支付结果首次读取故障：原页重试后继续等待并显示真实付款成功', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('checkout-result-read'))
  const { orderId } = await json<{ orderId: string }>(post(page.request, '/api/checkout', { packageId: 'starter', locale: 'en' }))
  let unavailable = true
  await page.route(`**/api/orders/${orderId}`, route => unavailable
    ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto(`/checkout/success?order=${orderId}`)
  const result = page.getByTestId('checkout-result')
  const failure = page.getByTestId('checkout-order-failure')
  const retry = failure.getByRole('button', { name: content.en.common.retry, exact: true })
  await expect(retry).toBeVisible()
  await expect(result.getByRole('heading', { name: content.en.checkout.successTitle, exact: true })).toHaveCount(0)
  unavailable = false
  await retry.click()
  await expect(failure).toHaveCount(0)
  await expect(result).toHaveAttribute('data-status', 'pending')
  await json(post(page.request, '/api/mock-payments/complete', { orderId, outcome: 'paid' }))
  await expect(result.getByRole('heading', { name: content.en.checkout.successTitle, exact: true })).toBeVisible()
})

// 独立余额刷新失败不能把服务端已确认的付款覆盖成订单查询错误。
test('支付结果已付款：余额刷新失败仍显示成功且会话可原页恢复', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('checkout-result-balance'))
  const orderId = await buyPackage(page.request, 'starter')
  let reads = 0, unavailable = true
  await page.route('**/api/me', route => {
    reads++
    return reads > 1 && unavailable
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue()
  })
  await page.goto(`/checkout/success?order=${orderId}`)
  const success = page.getByTestId('checkout-result').getByRole('heading', { name: content.en.checkout.successTitle, exact: true })
  await expect(success).toBeVisible()
  const failure = page.getByTestId('session-failure')
  await expect(failure).toBeVisible()
  await expect(page.getByTestId('checkout-order-failure')).toHaveCount(0)
  unavailable = false
  await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
  await expect(failure).toHaveCount(0)
  await expect(success).toBeVisible()
})

test('支付结果首次会话失败：明确故障并原页恢复真实订单', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('checkout-result-session'))
  const orderId = await buyPackage(page.request, 'starter')
  let unavailable = true
  await page.route('**/api/me', route => unavailable
    ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto(`/checkout/success?order=${orderId}`)
  await expect(page.getByTestId('checkout-session-failure')).toBeVisible()
  await expect(page.getByText(content.en.common.signInRequired, { exact: true })).toHaveCount(0)
  unavailable = false
  await page.getByTestId('checkout-session-failure').getByRole('button', { name: content.en.common.retry, exact: true }).click()
  await expect(page.getByTestId('checkout-result').getByRole('heading', { name: content.en.checkout.successTitle, exact: true })).toBeVisible()
})
