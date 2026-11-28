import { expect, test, type APIRequestContext } from '@playwright/test'
import { devLogin, json, post, uniqueEmail } from './helpers'

type Email = { id: string; dedupe_key: string; status: string; subject: string | null; attempts: number }
/** 真实contact通知创建outbox，contact响应不提供id，改从管理留言查询真实目标。 */
async function fixture(request: APIRequestContext) {
  const email = uniqueEmail('email-read'), message = `独立真实邮件读取 ${email}`
  await json(post(request, '/api/contact', { email, topic: 'billing', message }), 201)
  await devLogin(request, 'admin@example.com')
  const { messages } = await json<{ messages: { id: string; email: string }[] }>(request.get('/api/admin/messages?status=open'))
  const item = messages.find(item => item.email === email)
  if (!item) throw new Error('Real contact message missing')
  const { emails } = await json<{ emails: Email[] }>(request.get(`/api/admin/emails?q=${encodeURIComponent(item.id)}`))
  const result = emails.find(email => email.dedupe_key.startsWith(`admin_contact:${item.id}:`))
  expect(result).toBeDefined()
  if (!result) throw new Error('Real contact outbox missing')
  return { item, result }
}

test('后台邮件首次读取故障：重试恢复真实contact通知', async ({ page }) => {
  const { item, result } = await fixture(page.request)
  let broken = true
  await page.route('**/api/admin/emails?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/emails')
  const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(failure).toBeVisible(); await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
  await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId('admin-emails')).toBeVisible()
  await page.getByPlaceholder('收件人 / 订单号 / 举报编号').fill(item.id)
  await page.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(page.locator(`[data-testid="admin-email-row"][data-key="${result.dedupe_key}"]`)).toBeVisible()
})

test('后台邮件刷新故障：保真实发件记录和搜索，原页重试不改变邮件事实', async ({ page }) => {
  const { item, result } = await fixture(page.request)
  await page.goto('/admin/emails')
  await expect(page.getByTestId('admin-emails')).toBeVisible()
  const input = page.getByPlaceholder('收件人 / 订单号 / 举报编号')
  await input.fill(item.id); await page.getByRole('button', { name: '搜索', exact: true }).click()
  const row = page.locator(`[data-testid="admin-email-row"][data-key="${result.dedupe_key}"]`)
  await expect(row).toBeVisible()
  const text = await row.innerText()
  let broken = true
  await page.route('**/api/admin/emails?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
  await expect(failure).toBeVisible()
  expect(await row.innerText()).toBe(text); await expect(input).toHaveValue(item.id)
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(failure).toHaveCount(0); await expect(row).toBeVisible()
  const { emails } = await json<{ emails: Email[] }>(page.request.get(`/api/admin/emails?q=${encodeURIComponent(item.id)}`))
  expect(emails.find(email => email.id === result.id)).toEqual(result)
})
