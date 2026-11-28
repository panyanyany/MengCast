import { expect, test } from '@playwright/test'
import { ORIGIN, buyPackage, credits, devLogin, json, ledger, pkg, post, uniqueEmail } from './helpers'

test('后台同订单危险动作互斥：查单在途暂停补单，失败后可恢复真实补单', async ({ page, playwright }) => {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    await devLogin(buyer, uniqueEmail('order-busy'))
    const { orderId } = await json<{ orderId: string }>(post(buyer, '/api/checkout', { packageId: 'starter', locale: 'en' }))
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept('互斥后真实补单') : dialog.accept())
    let reconciles = 0, marks = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(`**/api/admin/orders/${orderId}/reconcile`, async route => {
      reconciles++; await gate
      await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    })
    await page.route(`**/api/admin/orders/${orderId}/mark-paid`, route => { marks++; return route.continue() })
    await page.goto(`/admin/orders/${orderId}`)
    const reconcile = page.getByTestId(`reconcile-${orderId}`), mark = page.getByTestId(`mark-paid-${orderId}`)
    await reconcile.click()
    await expect.poll(() => reconciles).toBe(1)
    await expect(reconcile).toBeDisabled()
    await expect(mark).toBeDisabled()
    // 原生点击重放也不得新增HTTP。
    await mark.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    release()
    await expect(mark).toBeEnabled()
    expect(marks).toBe(0)
    expect(await credits(buyer)).toBe(0)
    expect(await ledger(buyer)).toEqual([])
    await mark.click()
    await expect(page.getByTestId('admin-order-detail')).toContainText('已支付')
    expect(await credits(buyer)).toBe(pkg('starter').credits)
    expect((await ledger(buyer)).map(row => [row.reason, row.delta])).toEqual([['purchase', pkg('starter').credits]])
    await expect(page.getByTestId('order-timeline')).toContainText('互斥后真实补单')
    expect(marks).toBe(1)
  } finally { release(); await buyer.dispose() }
})

test('后台退款失败恢复：不误报退款，恢复后核真实订单余额流水与审计', async ({ page, playwright }) => {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(buyer, uniqueEmail('order-refund-retry'))
    const orderId = await buyPackage(buyer, 'starter')
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.type() === 'prompt'
      ? dialog.accept(dialog.message().includes('退款金额') ? '' : '故障恢复退款') : dialog.accept())
    let broken = true
    await page.route(`**/api/admin/orders/${orderId}/refund`, route => broken
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto(`/admin/orders/${orderId}`)
    const refund = page.getByTestId(`refund-${orderId}`)
    await refund.click()
    await expect(refund).toBeEnabled()
    await expect(page.getByTestId('admin-order-refunded')).toContainText('0 积分')
    expect(await credits(buyer)).toBe(pkg('starter').credits)
    expect((await ledger(buyer)).filter(row => row.reason === 'order_refund')).toEqual([])
    broken = false
    await refund.click()
    await expect(page.getByTestId('admin-order-detail')).toContainText('已退款')
    await expect(page.getByTestId('admin-order-refunded')).toContainText(`${pkg('starter').credits} 积分`)
    expect(await credits(buyer)).toBe(0)
    expect((await ledger(buyer)).filter(row => row.reason === 'order_refund').map(row => row.delta)).toEqual([-pkg('starter').credits])
    await expect(page.getByTestId('order-timeline')).toContainText('故障恢复退款')
    const detail = await json<{ order: { status: string; refunded_credits: number } }>(page.request.get(`/api/admin/orders/${orderId}`))
    expect(detail.order).toMatchObject({ status: 'refunded', refunded_credits: pkg('starter').credits })
  } finally { await buyer.dispose() }
})

test('后台切换订单：迟到补单不刷新新订单或误变更新订单财务', async ({ page, playwright }) => {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    await devLogin(buyer, uniqueEmail('order-late'))
    const a = await json<{ orderId: string }>(post(buyer, '/api/checkout', { packageId: 'starter', locale: 'en' }))
    const b = await json<{ orderId: string }>(post(buyer, '/api/checkout', { packageId: 'starter', locale: 'en' }))
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept('A迟到补单') : dialog.accept())
    let pending = false, reads = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(`**/api/admin/orders/${a.orderId}/mark-paid`, async route => { pending = true; await gate; await route.continue() })
    await page.route(`**/api/admin/orders/${b.orderId}`, route => { reads++; return route.continue() })
    await page.goto(`/admin/orders/${a.orderId}`)
    await page.getByTestId(`mark-paid-${a.orderId}`).click()
    await expect.poll(() => pending).toBe(true)
    await page.getByRole('link', { name: '订单列表', exact: true }).click()
    await page.getByTestId(`order-link-${b.orderId}`).click()
    await expect(page.getByTestId(`mark-paid-${b.orderId}`)).toBeEnabled()
    const before = reads
    release()
    await expect.poll(() => credits(buyer)).toBe(pkg('starter').credits)
    await expect(page.getByTestId(`mark-paid-${b.orderId}`)).toBeEnabled()
    expect(reads).toBe(before)
    const detail = await json<{ order: { status: string; credits: number } }>(page.request.get(`/api/admin/orders/${b.orderId}`))
    expect(detail.order.status).toBe('pending')
    expect((await ledger(buyer)).map(row => [row.reason, row.ref_id, row.delta])).toEqual([['purchase', a.orderId, pkg('starter').credits]])
  } finally { release(); await buyer.dispose() }
})


for (const detail of [false, true]) test(`后台订单${detail ? '详情' : '列表'}首次故障：错误重试恢复独立真实订单`, async ({ page, playwright }) => {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(buyer, uniqueEmail('order-first-read'))
    const { orderId } = await json<{ orderId: string }>(post(buyer, '/api/checkout', { packageId: 'starter', locale: 'en' }))
    await devLogin(page.request, 'admin@example.com')
    let broken = true
    await page.route(detail ? `**/api/admin/orders/${orderId}` : '**/api/admin/orders?*', route => broken
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto(detail ? `/admin/orders/${orderId}` : '/admin/orders')
    const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
    await expect(failure).toBeVisible()
    await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
    await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
    broken = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    if (detail) {
      await expect(page.getByRole('heading', { name: `订单 ${orderId}`, exact: true })).toBeVisible()
      await expect(page.getByTestId('admin-order-detail')).toContainText('待支付')
      await expect(page.getByTestId(`mark-paid-${orderId}`)).toBeEnabled()
    } else await expect(page.getByTestId(`order-link-${orderId}`)).toBeVisible()
    await expect(failure).toHaveCount(0)
    expect(await credits(buyer)).toBe(0)
    expect(await ledger(buyer)).toEqual([])
  } finally { await buyer.dispose() }
})

for (const detail of [false, true]) test(`后台订单${detail ? '详情' : '列表'}刷新故障：保旧凭证暂停退款，重试后真实退款`, async ({ page, playwright }) => {
  const buyer = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(buyer, uniqueEmail('order-read-stale'))
    const orderId = await buyPackage(buyer, 'starter')
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.type() === 'prompt'
      ? dialog.accept(dialog.message().includes('退款金额') ? '' : '读取恢复后退款') : dialog.accept())
    await page.goto(detail ? `/admin/orders/${orderId}` : '/admin/orders')
    if (!detail) {
      await page.getByPlaceholder('订单号 / 邮箱 / 支付商流水号').fill(orderId)
      await page.getByRole('button', { name: '搜索', exact: true }).click()
    }
    const refund = page.getByTestId(`refund-${orderId}`)
    await expect(refund).toBeEnabled()
    const record = detail ? page.getByTestId('admin-order-detail') : page.getByTestId('admin-orders').locator('tbody tr').filter({ hasText: orderId })
    const before = await record.innerText()
    const timeline = detail ? await page.getByTestId('order-timeline').innerText() : null
    let broken = true, posts = 0
    await page.route(detail ? `**/api/admin/orders/${orderId}` : '**/api/admin/orders?*', route => broken
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.route(`**/api/admin/orders/${orderId}/refund`, route => { posts++; return route.continue() })
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
    await expect(failure).toBeVisible()
    await expect(refund).toBeDisabled()
    expect(await record.innerText()).toBe(before)
    if (detail) expect(await page.getByTestId('order-timeline').innerText()).toBe(timeline)
    else await expect(page.getByPlaceholder('订单号 / 邮箱 / 支付商流水号')).toHaveValue(orderId)
    // 原生点击重放也不得新增HTTP。
    await refund.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(await credits(buyer)).toBe(pkg('starter').credits)
    expect((await ledger(buyer)).filter(row => row.reason === 'order_refund')).toEqual([])
    broken = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(refund).toBeEnabled()
    expect(posts).toBe(0)
    await refund.click()
    await expect(record).toContainText('已退款')
    expect(await credits(buyer)).toBe(0)
    expect((await ledger(buyer)).filter(row => row.reason === 'order_refund').map(row => row.delta)).toEqual([-pkg('starter').credits])
    expect(posts).toBe(1)
    const result = await json<{ order: { status: string; refunded_credits: number } }>(page.request.get(`/api/admin/orders/${orderId}`))
    expect(result.order).toMatchObject({ status: 'refunded', refunded_credits: pkg('starter').credits })
  } finally { await buyer.dispose() }
})
