import { expect, test, type APIRequestContext } from '@playwright/test'
import { ORIGIN, buyPackage, credits, devLogin, durationCredits, json, ledger, pkg, post, uniqueEmail, uploadPhoto } from './helpers'

type Generation = { id: string; status: string; refunded: boolean }
/** 走真实上传、扣费与mock挂起任务，不以假列表替代后台状态。 */
async function hang(request: APIRequestContext) {
  const { upload } = await json<{ upload: { id: string } }>(uploadPhoto(request), 201)
  const { generation } = await json<{ generation: Generation }>(post(request, '/api/generations', { uploadId: upload.id, durationId: 'short', mockOutcome: 'hang' }), 201)
  await expect.poll(async () => (await json<{ generation: Generation }>(request.get(`/api/generations/${generation.id}`))).generation.status, { timeout: 30_000 }).toBe('processing')
  return generation.id
}
/** 原生HTTP观察余额、批次、流水及动作审计；不只核请求次数。 */
async function financial(admin: APIRequestContext, owner: APIRequestContext, userId: string, expected: number) {
  const detail = await json<{ user: { credits: number }; grants: { remaining: number }[] }>(admin.get(`/api/admin/users/${userId}`))
  expect(detail.user.credits).toBe(expected)
  expect(await credits(owner)).toBe(expected)
  expect(detail.grants.reduce((sum, grant) => sum + grant.remaining, 0)).toBe(expected)
  expect((await ledger(owner)).reduce((sum, row) => sum + row.delta, 0)).toBe(expected)
}

test('后台生成列表首次故障：原页重试恢复真实挂起任务', async ({ page, playwright }) => {
  const owner = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    await devLogin(owner, uniqueEmail('gen-first')); await buyPackage(owner, 'starter')
    const id = await hang(owner)
    await devLogin(page.request, 'admin@example.com')
    let broken = true
    await page.route('**/api/admin/generations?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto('/admin/generations')
    const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
    await expect(failure).toBeVisible()
    await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
    await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
    broken = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByTestId('admin-generations').locator('tbody tr').filter({ hasText: id })).toBeVisible()
  } finally { await owner.dispose() }
})

test('后台生成刷新故障：保任务禁退款，恢复后唯一退款和三账一致', async ({ page, playwright }) => {
  const owner = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    const user = await devLogin(owner, uniqueEmail('gen-stale')); await buyPackage(owner, 'starter')
    const id = await hang(owner), cost = durationCredits('short'), initial = pkg('starter').credits
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.accept())
    await page.goto('/admin/generations')
    await page.getByPlaceholder('任务 ID / 邮箱 / 服务商请求 ID').fill(id)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const row = page.getByTestId('admin-generations').locator('tbody tr').filter({ hasText: id })
    const fail = row.getByRole('button', { name: '标记失败', exact: true })
    await expect(fail).toBeEnabled()
    const before = await row.innerText()
    let broken = true, posts = 0
    await page.route('**/api/admin/generations?*', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.route(`**/api/admin/generations/${id}/fail`, route => { posts++; return route.continue() })
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
    await expect(failure).toBeVisible(); await expect(fail).toBeDisabled()
    expect(await row.innerText()).toBe(before)
    await expect(page.getByPlaceholder('任务 ID / 邮箱 / 服务商请求 ID')).toHaveValue(id)
    await fail.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await financial(page.request, owner, user.id, initial - cost)
    broken = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(fail).toBeEnabled(); expect(posts).toBe(0)
    await fail.click()
    await expect(row).toContainText('已退积分')
    await financial(page.request, owner, user.id, initial)
    const entries = (await ledger(owner)).filter(entry => entry.ref_id === id)
    expect(entries.map(entry => [entry.reason, entry.delta]).sort()).toEqual([['generation', -cost], ['generation_refund', cost]])
    const audit = await json<{ entries: { action: string; target_id: string }[] }>(page.request.get('/api/admin/audit'))
    expect(audit.entries.filter(entry => entry.action === 'generation.fail' && entry.target_id === id)).toHaveLength(1)
    const result = await json<{ generation: Generation }>(owner.get(`/api/generations/${id}`))
    expect(result.generation).toMatchObject({ status: 'failed', refunded: true })
    expect(posts).toBe(1)
  } finally { await owner.dispose() }
})

test('后台生成页互斥：失败保两任务，恢复仅退款一个任务', async ({ page, playwright }) => {
  const owner = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    const user = await devLogin(owner, uniqueEmail('gen-busy'))
    const packs = Math.ceil(2 * durationCredits('short') / pkg('starter').credits)
    for (let i = 0; i < packs; i++) await buyPackage(owner, 'starter')
    const first = await hang(owner), second = await hang(owner), cost = durationCredits('short')
    await devLogin(page.request, 'admin@example.com'); page.on('dialog', dialog => dialog.accept())
    await page.goto('/admin/generations')
    await page.getByPlaceholder('任务 ID / 邮箱 / 服务商请求 ID').fill(user.email)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const rows = page.getByTestId('admin-generations').locator('tbody tr')
    const a = rows.filter({ hasText: first }).getByRole('button', { name: '标记失败', exact: true })
    const b = rows.filter({ hasText: second }).getByRole('button', { name: '标记失败', exact: true })
    let broken = true, posts = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/admin/generations/*/fail', async route => {
      posts++
      if (broken) { await gate; await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) }
      else await route.continue()
    })
    await a.click(); await expect.poll(() => posts).toBe(1)
    await expect(a).toBeDisabled(); await expect(b).toBeDisabled()
    await b.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    release(); await expect(a).toBeEnabled(); await expect(b).toBeEnabled()
    expect(posts).toBe(1)
    const total = packs * pkg('starter').credits
    await financial(page.request, owner, user.id, total - 2 * cost)
    expect((await ledger(owner)).filter(entry => entry.reason === 'generation_refund')).toEqual([])
    broken = false; await a.click()
    await expect(rows.filter({ hasText: first })).toContainText('已退积分')
    await expect(b).toBeEnabled()
    await financial(page.request, owner, user.id, total - cost)
    expect((await ledger(owner)).filter(entry => entry.reason === 'generation_refund').map(entry => [entry.ref_id, entry.delta])).toEqual([[first, cost]])
    expect((await json<{ generation: Generation }>(owner.get(`/api/generations/${second}`))).generation.status).toBe('processing')
    expect(posts).toBe(2)
  } finally { release(); await owner.dispose() }
})

test('后台生成切换筛选：迟到退款不重取新资源或污染新任务', async ({ page, playwright }) => {
  const owner = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    await devLogin(owner, uniqueEmail('gen-late'))
    for (let i = 0; i < Math.ceil(2 * durationCredits('short') / pkg('starter').credits); i++) await buyPackage(owner, 'starter')
    const first = await hang(owner), second = await hang(owner)
    await devLogin(page.request, 'admin@example.com'); page.on('dialog', dialog => dialog.accept())
    const gate = new Promise<void>(resolve => { release = resolve })
    let pending = false, secondReads = 0
    await page.route(`**/api/admin/generations/${first}/fail`, async route => { pending = true; await gate; await route.continue() })
    await page.route('**/api/admin/generations?*', route => {
      if (new URL(route.request().url()).searchParams.get('q') === second) secondReads++
      return route.continue()
    })
    await page.goto('/admin/generations')
    const input = page.getByPlaceholder('任务 ID / 邮箱 / 服务商请求 ID')
    await input.fill(first); await page.getByRole('button', { name: '搜索', exact: true }).click()
    await page.getByTestId('admin-generations').locator('tbody tr').filter({ hasText: first }).getByRole('button', { name: '标记失败', exact: true }).click()
    await expect.poll(() => pending).toBe(true)
    await input.fill(second); await page.getByRole('button', { name: '搜索', exact: true }).click()
    const row = page.getByTestId('admin-generations').locator('tbody tr').filter({ hasText: second })
    await expect(row).toBeVisible()
    const before = secondReads
    release()
    await expect.poll(async () => (await json<{ generation: Generation }>(owner.get(`/api/generations/${first}`))).generation.status).toBe('failed')
    await expect(row.getByRole('button', { name: '标记失败', exact: true })).toBeEnabled()
    await expect(input).toHaveValue(second)
    expect(secondReads).toBe(before)
    expect((await ledger(owner)).filter(entry => entry.reason === 'generation_refund').map(entry => [entry.ref_id, entry.delta])).toEqual([[first, durationCredits('short')]])
    expect((await json<{ generation: Generation }>(owner.get(`/api/generations/${second}`))).generation.status).toBe('processing')
  } finally { release(); await owner.dispose() }
})
