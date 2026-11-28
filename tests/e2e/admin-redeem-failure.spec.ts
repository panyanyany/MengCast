import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { ORIGIN, credits, devLogin, json, ledger, post, uniqueEmail } from './helpers'

type Created = { batchId: string; codes: string[] }
const raw = (code: string) => code.replace(/-/g, '')
async function seed(request: APIRequestContext) {
  await devLogin(request, 'admin@example.com')
  return json<Created>(post(request, '/api/admin/redeem-codes', { credits: 7, count: 1, maxUses: 2, note: uniqueEmail('redeem-fixture') }), 201)
}
async function fill(page: Page, note: string) {
  await page.getByTestId('redeem-credits').fill('7')
  await page.getByTestId('redeem-note').fill(note)
}
async function find(page: Page, code: string) {
  await page.getByPlaceholder('兑换码 / 备注').fill(raw(code))
  await page.getByRole('button', { name: '搜索', exact: true }).click()
  const row = page.locator(`[data-code="${raw(code)}"]`)
  await expect(row).toBeVisible()
  return row
}
async function audit(request: APIRequestContext, action: string, id: string) {
  const { entries } = await json<{ entries: { action: string; target_id: string }[] }>(request.get('/api/admin/audit?page=1'))
  expect(entries.filter(row => row.action === action && row.target_id === id)).toHaveLength(1)
}

test('后台兑换码首次故障：不冒充空列表，重试恢复真实活动码', async ({ page }) => {
  const created = await seed(page.request)
  let fail = true
  await page.route('**/api/admin/redeem-codes?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/redeem-codes')
  await expect(page.getByRole('alert')).toContainText('加载失败')
  await fill(page, '故障时保留的输入')
  await expect(page.getByTestId('redeem-submit')).toBeDisabled()
  fail = false
  await expect(page.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await find(page, created.codes[0])
  await expect(page.getByTestId('redeem-note')).toHaveValue('故障时保留的输入')
})

test('后台兑换码刷新故障：保留输入和列表，恢复后真实停用且只记一条审计', async ({ page, playwright }) => {
  const created = await seed(page.request), code = created.codes[0]
  const user = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(user, uniqueEmail('redeem-consumer'))
    await page.goto('/admin/redeem-codes')
    const row = await find(page, code)
    await fill(page, 'dirty 输入')
    let fail = true
    await page.route('**/api/admin/redeem-codes?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('当前数据可能已过期')
    await expect(row).toContainText('可用')
    await expect(row.getByTestId('redeem-disable')).toBeDisabled()
    await expect(page.getByTestId('redeem-submit')).toBeDisabled()
    await expect(page.getByTestId('redeem-note')).toHaveValue('dirty 输入')
    fail = false
    await page.getByRole('button', { name: '重试', exact: true }).click()
    const before = await credits(user)
    await json(post(user, '/api/redeem', { code }))
    expect(await credits(user)).toBe(before + 7)
    expect((await ledger(user)).filter(entry => entry.reason === 'redeem' && entry.ref_id === raw(code))).toHaveLength(1)
    page.on('dialog', dialog => dialog.accept())
    await page.route(`**/api/admin/redeem-codes/${raw(code)}/disable`, route => route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }))
    await row.getByTestId('redeem-disable').click()
    await expect(row.getByTestId('redeem-disable')).toBeEnabled()
    const unchanged = await json<{ codes: { code: string; disabled_at: string | null }[] }>(page.request.get(`/api/admin/redeem-codes?q=${raw(code)}`))
    expect(unchanged.codes.find(item => item.code === raw(code))?.disabled_at).toBeNull()
    await page.unroute(`**/api/admin/redeem-codes/${raw(code)}/disable`)
    await row.getByTestId('redeem-disable').click()
    await expect(row).toContainText('已停用')
    await audit(page.request, 'redeem.disable', raw(code))
    expect(await credits(user)).toBe(before + 7)
  } finally { await user.dispose() }
})

test('后台兑换码创建失败互斥：保留输入，恢复后真实创建消费与唯一审计', async ({ page, playwright }) => {
  const existing = await seed(page.request)
  const user = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    await devLogin(user, uniqueEmail('new-code-consumer'))
    await page.goto('/admin/redeem-codes')
    const row = await find(page, existing.codes[0])
    const note = uniqueEmail('new-code')
    await fill(page, note)
    page.on('dialog', dialog => dialog.accept())
    let creates = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/admin/redeem-codes', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      creates++; await gate
      await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    })
    await page.getByTestId('redeem-submit').click()
    await expect.poll(() => creates).toBe(1)
    await expect(row.getByTestId('redeem-disable')).toBeDisabled()
    await page.getByTestId('redeem-create').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    release()
    await expect(page.getByTestId('redeem-submit')).toBeEnabled()
    expect(creates).toBe(1)
    await expect(page.getByTestId('redeem-note')).toHaveValue(note)
    await expect(page.getByTestId('redeem-created')).toHaveCount(0)
    await page.unroute('**/api/admin/redeem-codes')
    await page.getByTestId('redeem-submit').click()
    const codes = page.getByTestId('redeem-created-codes')
    await expect(codes).toBeVisible()
    const code = await codes.inputValue()
    await expect(page.getByPlaceholder('兑换码 / 备注')).toHaveValue('')
    await expect(page.locator(`[data-code="${raw(code)}"]`)).toBeVisible()
    const href = await page.getByTestId('redeem-csv').getAttribute('href')
    const batchId = new URL(href!, ORIGIN).searchParams.get('batch')!
    await audit(page.request, 'redeem.create', batchId)
    const before = await credits(user)
    await json(post(user, '/api/redeem', { code }))
    expect(await credits(user)).toBe(before + 7)
    expect((await ledger(user)).filter(entry => entry.reason === 'redeem' && entry.ref_id === raw(code))).toHaveLength(1)
  } finally { release(); await user.dispose() }
})

test('后台兑换码迟到创建：查询已切换，不覆盖新资源和输入', async ({ page }) => {
  const existing = await seed(page.request)
  let release = () => {}
  try {
    await page.goto('/admin/redeem-codes')
    await find(page, existing.codes[0])
    await fill(page, uniqueEmail('late-code'))
    page.on('dialog', dialog => dialog.accept())
    const gate = new Promise<void>(resolve => { release = resolve })
    let started = false
    await page.route('**/api/admin/redeem-codes', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch()
      started = true; await gate
      await route.fulfill({ response })
    })
    await page.getByTestId('redeem-submit').click()
    await expect.poll(() => started).toBe(true)
    const missing = uniqueEmail('no-such-code')
    await page.getByPlaceholder('兑换码 / 备注').fill(missing)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await expect(page.getByTestId('admin-redeem-row')).toHaveCount(0)
    release()
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeEnabled()
    await expect(page.getByPlaceholder('兑换码 / 备注')).toHaveValue(missing)
    await expect(page.getByTestId('redeem-created')).toHaveCount(0)
    await expect(page.getByTestId('admin-redeem-row')).toHaveCount(0)
  } finally { release() }
})
