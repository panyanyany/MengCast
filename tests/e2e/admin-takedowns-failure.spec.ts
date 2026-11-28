import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { devLogin, json, post, uniqueEmail } from './helpers'

type Report = { id: string; status: string; resolution_note: string | null }
const note = '真实故障恢复驳回原因'
/** 真实匿名举报，无需复制R2删除的大型fixture；下架回归由compliance覆盖。 */
async function fixture(request: APIRequestContext) {
  const { report } = await json<{ report: { id: string } }>(post(request, '/api/takedowns', {
    name: 'Independent Reporter', email: uniqueEmail('report-failure'), contentRef: 'https://example.invalid/independent-content',
    reason: 'copyright', attest: true, details: '独立举报故障验收',
  }), 201)
  await devLogin(request, 'admin@example.com')
  return report.id
}
/** open按due_at升序，逐真实分页定位新举报，不依赖历史数据少于50条。 */
async function reports(request: APIRequestContext, status: string) {
  const all: Report[] = []
  for (let page = 1; ; page++) {
    const { takedowns } = await json<{ takedowns: Report[] }>(request.get(`/api/admin/takedowns?status=${status}&page=${page}`))
    all.push(...takedowns)
    if (takedowns.length < 50) return all
  }
}
async function reveal(page: Page, id: string) {
  const index = (await reports(page.request, 'open')).findIndex(item => item.id === id)
  expect(index).toBeGreaterThanOrEqual(0)
  for (let n = 1; n <= Math.floor(index / 50); n++) {
    const response = page.waitForResponse(response => response.url().includes(`/api/admin/takedowns?status=open&page=${n + 1}`) && response.ok())
    await page.getByRole('button', { name: '下一页', exact: true }).click(); await response
  }
  await expect(page.locator(`[data-testid="takedown-item"][data-id="${id}"]`)).toBeVisible()
}
/** 仅核真实举报和审计结果，不拼不存在的财务或18表要求。 */
async function state(request: APIRequestContext, id: string, status: string, count: number) {
  const takedowns = await reports(request, status)
  expect(takedowns.find(item => item.id === id)).toMatchObject({ status, resolution_note: count ? note : null })
  const { entries } = await json<{ entries: { action: string; target_id: string; detail: string }[] }>(request.get('/api/admin/audit'))
  const audit = entries.filter(entry => entry.target_id === id)
  expect(audit).toHaveLength(count)
  if (count) {
    expect(audit[0].action).toBe('takedown.rejected')
    expect(JSON.parse(audit[0].detail)).toMatchObject({ note })
  }
}

test('后台举报首次故障：重试恢复独立真实举报', async ({ page }) => {
  const id = await fixture(page.request)
  let broken = true
  await page.route('**/api/admin/takedowns?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/takedowns')
  const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(failure).toBeVisible(); await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
  await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await reveal(page, id)
  await expect(page.locator(`[data-testid="takedown-item"][data-id="${id}"]`)).toBeVisible()
})

test('后台举报刷新故障：保举报禁下架驳回，恢复后真实驳回审计', async ({ page }) => {
  const id = await fixture(page.request)
  page.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept(note) : dialog.accept())
  await page.goto('/admin/takedowns'); await reveal(page, id)
  const card = page.locator(`[data-testid="takedown-item"][data-id="${id}"]`)
  const reject = card.getByRole('button', { name: '驳回', exact: true }), remove = card.getByRole('button', { name: '下架内容', exact: true })
  await expect(reject).toBeEnabled()
  const before = await card.innerText()
  let broken = true, posts = 0
  await page.route('**/api/admin/takedowns?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.route(`**/api/admin/takedowns/${id}/resolve`, route => { posts++; return route.continue() })
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
  await expect(failure).toBeVisible(); await expect(reject).toBeDisabled(); await expect(remove).toBeDisabled()
  expect(await card.innerText()).toBe(before)
  await reject.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await state(page.request, id, 'open', 0)
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(reject).toBeEnabled(); expect(posts).toBe(0)
  await reject.click(); await expect(card).toHaveCount(0)
  await state(page.request, id, 'rejected', 1); expect(posts).toBe(1)
})

test('后台举报动作互斥：失败保待处理，恢复仅一次驳回审计', async ({ page }) => {
  const id = await fixture(page.request)
  page.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept(note) : dialog.accept())
  await page.goto('/admin/takedowns'); await reveal(page, id)
  const card = page.locator(`[data-testid="takedown-item"][data-id="${id}"]`)
  const reject = card.getByRole('button', { name: '驳回', exact: true }), remove = card.getByRole('button', { name: '下架内容', exact: true })
  let broken = true, posts = 0, release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/admin/takedowns/${id}/resolve`, async route => {
    posts++
    if (broken) { await gate; await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) }
    else await route.continue()
  })
  try {
    await reject.click(); await expect.poll(() => posts).toBe(1)
    await expect(reject).toBeDisabled(); await expect(remove).toBeDisabled()
    await reject.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    release(); await expect(reject).toBeEnabled(); await expect(remove).toBeEnabled()
    expect(posts).toBe(1); await state(page.request, id, 'open', 0)
    broken = false; await reject.click(); await expect(card).toHaveCount(0)
    await state(page.request, id, 'rejected', 1); expect(posts).toBe(2)
  } finally { release() }
})

test('后台举报切换筛选：迟到驳回不刷新新资源', async ({ page }) => {
  const id = await fixture(page.request)
  page.on('dialog', dialog => dialog.type() === 'prompt' ? dialog.accept(note) : dialog.accept())
  await page.goto('/admin/takedowns'); await reveal(page, id)
  let pending = false, reads = 0, release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/admin/takedowns/${id}/resolve`, async route => { pending = true; await gate; await route.continue() })
  await page.route('**/api/admin/takedowns?*', route => {
    if (new URL(route.request().url()).searchParams.get('status') === 'rejected') reads++
    return route.continue()
  })
  try {
    await page.locator(`[data-testid="takedown-item"][data-id="${id}"]`).getByRole('button', { name: '驳回', exact: true }).click()
    await expect.poll(() => pending).toBe(true)
    const loaded = page.waitForResponse(response => response.url().includes('/api/admin/takedowns?status=rejected') && response.ok())
    await page.getByLabel('状态').selectOption('rejected'); await loaded
    const before = reads
    release()
    await expect.poll(async () => {
      const { takedowns } = await json<{ takedowns: Report[] }>(page.request.get('/api/admin/takedowns?status=rejected'))
      return takedowns.some(item => item.id === id)
    }).toBe(true)
    await expect(page.getByRole('button', { name: '刷新', exact: true })).toBeEnabled()
    await expect(page.getByLabel('状态')).toHaveValue('rejected'); expect(reads).toBe(before)
    await expect(page.locator(`[data-testid="takedown-item"][data-id="${id}"]`)).toHaveCount(0)
    await state(page.request, id, 'rejected', 1)
  } finally { release() }
})
