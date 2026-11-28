import { expect, test, type Page, type PlaywrightWorkerArgs } from '@playwright/test'
import { ORIGIN, credits, devLogin, json, post, uniqueEmail } from './helpers'

// 由真实积分调整产生审计，不伪造成功 GET 或直接写审计表。
async function fixture(page: Page, playwright: PlaywrightWorkerArgs['playwright']) {
  const target = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    const user = await devLogin(target, uniqueEmail('audit-read'))
    const before = await credits(target)
    await devLogin(page.request, 'admin@example.com')
    const note = `真实审计读取-${user.id}`
    await json(post(page.request, `/api/admin/users/${user.id}/credits`, { delta: 3, note }))
    expect(await credits(target)).toBe(before + 3)
    const result = await json<{ entries: { action: string; target_id: string; detail: string }[] }>(page.request.get('/api/admin/audit?page=1'))
    const matches = result.entries.filter(row => row.action === 'credits.adjust' && row.target_id === user.id)
    expect(matches).toHaveLength(1)
    expect(matches[0].detail).toContain(note)
    return { user, note }
  } finally { await target.dispose() }
}

test('后台审计首次故障：重试恢复真实积分调整记录', async ({ page, playwright }) => {
  const { user, note } = await fixture(page, playwright)
  let fail = true
  await page.route('**/api/admin/audit?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/audit')
  await expect(page.getByRole('alert')).toContainText('加载失败')
  await expect(page.getByTestId('admin-audit')).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  const row = page.getByTestId('admin-audit').getByRole('row').filter({ hasText: user.id })
  await expect(row).toContainText('调整积分')
  await expect(row).toContainText(note)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('后台审计刷新故障：保留记录并恢复同页读取', async ({ page, playwright }) => {
  const { user, note } = await fixture(page, playwright)
  let fail = false
  await page.route('**/api/admin/audit?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/audit')
  const table = page.getByTestId('admin-audit')
  await expect(table).toContainText(note)
  const before = await table.innerText()
  fail = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('当前数据可能已过期')
  expect(await table.innerText()).toBe(before)
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(table.getByRole('row').filter({ hasText: user.id })).toContainText(note)
})
