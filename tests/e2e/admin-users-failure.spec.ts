import { expect, test } from '@playwright/test'
import { ORIGIN, credits, devLogin, ledger, uniqueEmail } from './helpers'

test('后台用户列表首次故障：显示失败并原页重试真实列表', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  let broken = true
  await page.route('**/api/admin/users?*', route => broken
    ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/users')
  const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(failure).toBeVisible()
  await expect(page.getByText('暂无数据', { exact: true })).toHaveCount(0)
  await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false
  await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId('admin-users')).toBeVisible()
  await expect(failure).toHaveCount(0)
})

test('后台用户详情刷新故障：保余额和输入，暂停危险提交，原页恢复', async ({ page, playwright }) => {
  const target = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    const user = await devLogin(target, uniqueEmail('admin-stale'))
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.accept())
    await page.goto(`/admin/users/${user.id}`)
    await expect(page.getByTestId('admin-user-credits')).toHaveText('0')
    await page.getByTestId('admin-delta').fill('7')
    await page.getByTestId('admin-note').fill('故障时保留备注')
    await page.getByTestId('admin-expiry-days').fill('10')
    let broken = true, posts = 0
    await page.route(`**/api/admin/users/${user.id}`, route => broken
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.route(`**/api/admin/users/${user.id}/*`, route => {
      if (route.request().method() === 'POST') posts++
      return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    })
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
    await expect(failure).toBeVisible()
    await expect(page.getByTestId('admin-user-credits')).toHaveText('0')
    await expect(page.getByTestId('admin-delta')).toHaveValue('7')
    await expect(page.getByTestId('admin-note')).toHaveValue('故障时保留备注')
    await expect(page.getByTestId('admin-expiry-days')).toHaveValue('10')
    for (const button of [page.getByTestId('admin-adjust'), page.getByTestId('admin-ban'), page.getByRole('button', { name: '设为管理员', exact: true })]) await expect(button).toBeDisabled()
    // 原生form事件绕过disabled，入口也必须拒绝危险HTTP。
    await page.getByTestId('admin-adjust').evaluate(button => button.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    broken = false
    await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(failure).toHaveCount(0)
    await expect(page.getByTestId('admin-adjust')).toBeEnabled()
    expect(posts).toBe(0)
    expect(await credits(target)).toBe(0)
    expect(await ledger(target)).toEqual([])
  } finally { await target.dispose() }
})

test('后台危险操作互斥：失败保输入，恢复后真实余额流水仅变更一次', async ({ page, playwright }) => {
  const target = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    const user = await devLogin(target, uniqueEmail('admin-busy'))
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.accept())
    await page.goto(`/admin/users/${user.id}`)
    await page.getByTestId('admin-delta').fill('9')
    await page.getByTestId('admin-note').fill('互斥恢复')
    let posts = 0, broken = true
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(`**/api/admin/users/${user.id}/credits`, async route => {
      posts++
      if (broken) { await gate; await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) }
      else await route.continue()
    })
    await page.getByTestId('admin-adjust').click()
    await expect.poll(() => posts).toBe(1)
    for (const button of [page.getByTestId('admin-adjust'), page.getByTestId('admin-ban'), page.getByRole('button', { name: '设为管理员', exact: true })]) await expect(button).toBeDisabled()
    await page.getByTestId('admin-adjust').evaluate(button => button.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    release()
    await expect(page.getByTestId('admin-adjust')).toBeEnabled()
    await expect(page.getByTestId('admin-delta')).toHaveValue('9')
    await expect(page.getByTestId('admin-note')).toHaveValue('互斥恢复')
    expect(posts).toBe(1)
    expect(await credits(target)).toBe(0)
    broken = false
    await page.getByTestId('admin-adjust').click()
    await expect(page.getByTestId('admin-user-credits')).toHaveText('9')
    expect(await credits(target)).toBe(9)
    expect((await ledger(target)).map(row => [row.reason, row.delta])).toEqual([['admin_adjust', 9]])
    await expect(page.getByTestId('admin-user-audit')).toContainText('互斥恢复')
    expect(posts).toBe(2)
  } finally { release(); await target.dispose() }
})

test('后台切换目标用户：迟到调整不清空新表单或刷新新用户', async ({ page, playwright }) => {
  const first = await playwright.request.newContext({ baseURL: ORIGIN })
  const second = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}
  try {
    const a = await devLogin(first, uniqueEmail('admin-late-a'))
    const b = await devLogin(second, uniqueEmail('admin-late-b'))
    await devLogin(page.request, 'admin@example.com')
    page.on('dialog', dialog => dialog.accept())
    let bReads = 0
    await page.route(`**/api/admin/users/${b.id}`, route => { bReads++; return route.continue() })
    const gate = new Promise<void>(resolve => { release = resolve })
    let pending = false
    await page.route(`**/api/admin/users/${a.id}/credits`, async route => { pending = true; await gate; await route.continue() })
    await page.goto(`/admin/users/${a.id}`)
    await page.getByTestId('admin-delta').fill('3')
    await page.getByTestId('admin-note').fill('A迟到')
    await page.getByTestId('admin-adjust').click()
    await expect.poll(() => pending).toBe(true)
    // 使用真实SPA链接切换；不重导航重建Provider掩盖旧响应污染。
    await page.getByRole('link', { name: '用户列表', exact: true }).click()
    await page.getByRole('link', { name: b.email, exact: true }).click()
    await expect(page.getByTestId('admin-user-credits')).toHaveText('0')
    await page.getByTestId('admin-delta').fill('4')
    await page.getByTestId('admin-note').fill('B必须保留')
    const before = bReads
    release()
    await expect.poll(() => credits(first)).toBe(3)
    await expect(page.getByTestId('admin-delta')).toHaveValue('4')
    await expect(page.getByTestId('admin-note')).toHaveValue('B必须保留')
    await expect(page.getByTestId('admin-user-credits')).toHaveText('0')
    expect(bReads).toBe(before)
    expect(await credits(second)).toBe(0)
    expect((await ledger(first)).map(row => [row.reason, row.delta])).toEqual([['admin_adjust', 3]])
    expect(await ledger(second)).toEqual([])
  } finally { release(); await first.dispose(); await second.dispose() }
})
