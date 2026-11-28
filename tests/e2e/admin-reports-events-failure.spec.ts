import { expect, test, type Page, type PlaywrightWorkerArgs } from '@playwright/test'
import { ORIGIN, buyPackage, devLogin, json, uniqueEmail } from './helpers'

// 每个场景独立付款；页面成功数据始终来自真实后台接口。
async function fixture(page: Page, playwright: PlaywrightWorkerArgs['playwright']) {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(buyer, uniqueEmail('read-report-event'))
    const orderId = await buyPackage(buyer, 'starter')
    await devLogin(page.request, 'admin@example.com')
    const reports = await json<{ byProvider: { key: string; orders: number }[] }>(page.request.get('/api/admin/reports?days=30'))
    expect(reports.byProvider.find(row => row.key === 'mock')?.orders).toBeGreaterThan(0)
    const events = await json<{ events: { order_id: string; event_id: string; status: string }[] }>(page.request.get('/api/admin/payment-events?page=1'))
    expect(events.events.find(row => row.order_id === orderId)).toMatchObject({ status: 'processed', event_id: `mock_paid_${orderId}` })
    return orderId
  } finally { await buyer.dispose() }
}

async function firstFailure(page: Page, path: string, api: string, marker: string, text: string) {
  let fail = true
  await page.route(api, route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto(path)
  await expect(page.getByRole('alert')).toContainText('加载失败')
  await expect(page.getByTestId(marker)).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId(marker)).toContainText(text)
  await expect(page.getByRole('alert')).toHaveCount(0)
}

async function refreshFailure(page: Page, path: string, api: string, marker: string, text: string) {
  let fail = false
  await page.route(api, route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto(path)
  const table = page.getByTestId(marker)
  await expect(table).toContainText(text)
  const before = await table.innerText()
  fail = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('当前数据可能已过期')
  expect(await table.innerText()).toBe(before)
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(table).toContainText(text)
}

test('后台报表首次故障：重试恢复真实付款统计', async ({ page, playwright }) => {
  await fixture(page, playwright)
  await firstFailure(page, '/admin/reports', '**/api/admin/reports?*', 'report-provider', 'mock')
})

test('后台报表刷新故障：保留统计与时间范围，同页恢复', async ({ page, playwright }) => {
  await fixture(page, playwright)
  await refreshFailure(page, '/admin/reports', '**/api/admin/reports?*', 'report-provider', 'mock')
  await expect(page.getByLabel('时间范围')).toHaveValue('30')
  await expect(page.getByTestId('orders-csv')).toHaveAttribute('href', `${process.env.E2E_API_ORIGIN ?? ''}/api/admin/orders.csv?days=30`)
})

test('后台支付事件首次故障：重试恢复本场真实回调记录', async ({ page, playwright }) => {
  const orderId = await fixture(page, playwright)
  await firstFailure(page, '/admin/events', '**/api/admin/payment-events?*', 'admin-events', `mock_paid_${orderId}`)
})

test('后台支付事件刷新故障：保留真实事件并恢复读取', async ({ page, playwright }) => {
  const orderId = await fixture(page, playwright)
  await refreshFailure(page, '/admin/events', '**/api/admin/payment-events?*', 'admin-events', `mock_paid_${orderId}`)
  await expect(page.getByLabel('状态')).toHaveValue('')
})
