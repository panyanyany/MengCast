import { expect, test, type APIRequestContext } from '@playwright/test'
import { devLogin, json, post, uniqueEmail } from './helpers'

type Message = { id: string; email: string; message: string; status: string }
/** 独立真实留言，不借历史case或伪造管理列表。 */
async function fixture(request: APIRequestContext) {
  const email = uniqueEmail('message-failure'), text = `故障恢复独立留言 ${email}`
  await json(post(request, '/api/contact', { email, topic: 'bug', message: text }), 201)
  await devLogin(request, 'admin@example.com')
  const { messages } = await json<{ messages: Message[] }>(request.get('/api/admin/messages?status=open'))
  const item = messages.find(item => item.email === email && item.message === text)
  expect(item).toBeDefined()
  if (!item) throw new Error('Real contact fixture missing')
  return item
}
/** 状态和独立审计必须同时成立；按真实目标id过滤全部字段。 */
async function state(request: APIRequestContext, id: string, status: string, auditCount: number) {
  const { messages } = await json<{ messages: Message[] }>(request.get(`/api/admin/messages?status=${status}`))
  expect(messages.find(item => item.id === id)?.status).toBe(status)
  const { entries } = await json<{ entries: { action: string; target_id: string; detail: string }[] }>(request.get('/api/admin/audit'))
  const audit = entries.filter(entry => entry.action === 'message.status' && entry.target_id === id)
  expect(audit).toHaveLength(auditCount)
  if (auditCount) expect(JSON.parse(audit[0].detail)).toEqual({ status })
}

test('后台留言首次故障：重试恢复独立真实留言', async ({ page }) => {
  const item = await fixture(page.request)
  let broken = true
  await page.route('**/api/admin/messages?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/messages')
  const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(failure).toBeVisible(); await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
  await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId('admin-messages')).toContainText(item.message)
})

test('后台留言刷新故障：保卡片禁变更，重试后真实状态审计同步提交', async ({ page }) => {
  const item = await fixture(page.request)
  await page.goto('/admin/messages')
  const card = page.getByTestId('admin-messages').locator('.card').filter({ hasText: item.message })
  const toggle = card.getByRole('button', { name: '标记已处理', exact: true })
  await expect(toggle).toBeEnabled()
  const before = await card.innerText()
  let broken = true, posts = 0
  await page.route('**/api/admin/messages?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.route(`**/api/admin/messages/${item.id}/status`, route => { posts++; return route.continue() })
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
  await expect(failure).toBeVisible(); await expect(toggle).toBeDisabled()
  expect(await card.innerText()).toBe(before)
  await toggle.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await state(page.request, item.id, 'open', 0)
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(toggle).toBeEnabled(); expect(posts).toBe(0)
  await toggle.click(); await expect(card).toHaveCount(0)
  await state(page.request, item.id, 'closed', 1)
  expect(posts).toBe(1)
})

test('后台留言动作失败：保原状态且释放互斥，恢复只提交一次状态审计', async ({ page }) => {
  const item = await fixture(page.request)
  page.on('dialog', dialog => dialog.accept())
  await page.goto('/admin/messages')
  const card = page.getByTestId('admin-messages').locator('.card').filter({ hasText: item.message })
  const toggle = card.getByRole('button', { name: '标记已处理', exact: true })
  let broken = true, posts = 0, release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/admin/messages/${item.id}/status`, async route => {
    posts++
    if (broken) { await gate; await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) }
    else await route.continue()
  })
  try {
    await toggle.click(); await expect.poll(() => posts).toBe(1); await expect(toggle).toBeDisabled()
    await toggle.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    release(); await expect(toggle).toBeEnabled(); expect(posts).toBe(1)
    await state(page.request, item.id, 'open', 0)
    broken = false; await toggle.click(); await expect(card).toHaveCount(0)
    await state(page.request, item.id, 'closed', 1); expect(posts).toBe(2)
  } finally { release() }
})

test('后台留言切换筛选：迟到状态提交不刷新新资源', async ({ page }) => {
  const item = await fixture(page.request)
  await page.goto('/admin/messages')
  let pending = false, reads = 0, release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/admin/messages/${item.id}/status`, async route => { pending = true; await gate; await route.continue() })
  await page.route('**/api/admin/messages?*', route => {
    if (new URL(route.request().url()).searchParams.get('status') === 'closed') reads++
    return route.continue()
  })
  try {
    await page.getByTestId('admin-messages').locator('.card').filter({ hasText: item.message }).getByRole('button', { name: '标记已处理', exact: true }).click()
    await expect.poll(() => pending).toBe(true)
    const loaded = page.waitForResponse(response => response.url().includes('/api/admin/messages?status=closed') && response.ok())
    await page.getByLabel('状态').selectOption('closed'); await loaded
    const before = reads
    release()
    await expect.poll(async () => {
      const { messages } = await json<{ messages: Message[] }>(page.request.get('/api/admin/messages?status=closed'))
      return messages.some(message => message.id === item.id)
    }).toBe(true)
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeEnabled()
    await expect(page.getByLabel('状态')).toHaveValue('closed')
    expect(reads).toBe(before)
    await expect(page.getByTestId('admin-messages')).not.toContainText(item.message)
    await state(page.request, item.id, 'closed', 1)
  } finally { release() }
})
