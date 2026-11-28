import { expect, test, type APIRequestContext } from '@playwright/test'
import { ORIGIN, credits, devLogin, json, ledger, post, uniqueEmail } from './helpers'

type View = { values: Record<string, number | boolean | string>; defaults: Record<string, number | boolean | string>; overrides: { key: string; updatedBy: string | null }[] }
type Audit = { id: string; action: string; detail: string }
const view = (request: APIRequestContext) => json<View>(request.get('/api/admin/settings'))
const differentBonus = (original: View) => [7, 8, 9].find(value => value !== Number(original.values.signupBonusCredits) && value !== Number(original.defaults.signupBonusCredits)) ?? 10
const audits = async (request: APIRequestContext) => (await json<{ entries: Audit[] }>(request.get('/api/admin/audit'))).entries.filter(entry => entry.action === 'settings.update')

// 设置为全局状态；任何真实保存必须finally恢复原值，不能影响后续浏览器case。
test('后台设置首次故障：原页重试恢复真实配置', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  const original = await view(page.request)
  let broken = true
  await page.route('**/api/admin/settings', route => broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/settings')
  const failure = page.getByRole('alert').filter({ hasText: '加载失败' })
  await expect(failure).toBeVisible()
  await expect(failure.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByTestId('setting-signupBonusCredits')).toHaveValue(String(original.values.signupBonusCredits))
})

test('后台设置读取故障：保未保存输入，暂停保存探测，恢复不覆盖编辑', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  const original = await view(page.request), next = differentBonus(original)
  await page.goto('/admin/settings')
  const input = page.getByTestId('setting-signupBonusCredits')
  await expect(input).toHaveValue(String(original.values.signupBonusCredits))
  await input.fill(String(next))
  let broken = true, posts = 0
  await page.route('**/api/admin/settings', route => {
    if (route.request().method() === 'POST') { posts++; return route.continue() }
    return broken ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue()
  })
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
  await expect(failure).toBeVisible(); await expect(input).toHaveValue(String(next))
  await expect(page.getByTestId('settings-save')).toBeDisabled()
  await expect(page.getByTestId('probe-all')).toBeDisabled()
  for (const button of await page.getByTestId('probe-run').all()) await expect(button).toBeDisabled()
  await page.getByTestId('settings-form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(failure).toHaveCount(0); await expect(input).toHaveValue(String(next))
  await expect(page.getByTestId('settings-save')).toBeEnabled()
  expect(posts).toBe(0); expect(await view(page.request)).toEqual(original)
})

test('后台设置保存失败：互斥保输入，恢复保存审计并被新用户真实消费', async ({ page, playwright }) => {
  await devLogin(page.request, 'admin@example.com')
  const original = await view(page.request), before = await audits(page.request)
  const next = differentBonus(original)
  const visitor = await playwright.request.newContext({ baseURL: ORIGIN })
  let release = () => {}, changed = false
  try {
    await page.goto('/admin/settings'); page.on('dialog', dialog => dialog.accept())
    const input = page.getByTestId('setting-signupBonusCredits')
    await expect(input).toHaveValue(String(original.values.signupBonusCredits))
    await input.fill(String(next))
    let broken = true, posts = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/admin/settings', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      posts++
      if (broken) { await gate; await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) }
      else { changed = true; await route.continue() }
    })
    await page.getByTestId('settings-save').click(); await expect.poll(() => posts).toBe(1)
    await expect(page.getByTestId('settings-save')).toBeDisabled(); await expect(page.getByTestId('probe-all')).toBeDisabled()
    await expect(input).toBeDisabled()
    await page.getByTestId('settings-form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    release(); await expect(page.getByTestId('settings-message')).toContainText('保存失败')
    await expect(input).toHaveValue(String(next)); await expect(page.getByTestId('settings-save')).toBeEnabled()
    expect(posts).toBe(1); expect(await view(page.request)).toEqual(original); expect(await audits(page.request)).toEqual(before)
    broken = false; await page.getByTestId('settings-save').click()
    await expect(page.getByTestId('settings-message')).toContainText('已保存 1 项')
    await expect(page.getByTestId('settings-save')).toContainText('没有修改')
    const saved = await view(page.request)
    expect(saved.values.signupBonusCredits).toBe(next)
    expect(saved.overrides).toContainEqual(expect.objectContaining({ key: 'signupBonusCredits', updatedBy: 'admin@example.com' }))
    const fresh = (await audits(page.request)).filter(entry => !before.some(old => old.id === entry.id))
    expect(fresh).toHaveLength(1)
    expect(JSON.parse(fresh[0].detail)).toEqual({ signupBonusCredits: { from: original.values.signupBonusCredits, to: next } })
    await devLogin(visitor, uniqueEmail('settings-consume'))
    expect(await credits(visitor)).toBe(next)
    expect((await ledger(visitor)).map(entry => [entry.reason, entry.delta])).toEqual([['signup_bonus', next]])
    expect(posts).toBe(2)
  } finally {
    release()
    if (changed) await json(post(page.request, '/api/admin/settings', { values: { signupBonusCredits: original.values.signupBonusCredits } }))
    await visitor.dispose()
  }
})

test('后台设置保存成功后读取故障：明确保存事实且暂停重提，重试恢复', async ({ page }) => {
  await devLogin(page.request, 'admin@example.com')
  const original = await view(page.request), before = await audits(page.request)
  const next = differentBonus(original)
  let changed = false
  try {
    await page.goto('/admin/settings'); page.on('dialog', dialog => dialog.accept())
    const input = page.getByTestId('setting-signupBonusCredits')
    await expect(input).toHaveValue(String(original.values.signupBonusCredits))
    await input.fill(String(next))
    let broken = false, posts = 0
    await page.route('**/api/admin/settings', async route => {
      if (route.request().method() === 'POST') {
        posts++; changed = true
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        broken = true; await route.fulfill({ response })
      } else if (broken) await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
      else await route.continue()
    })
    await page.getByTestId('settings-save').click()
    const failure = page.getByRole('alert').filter({ hasText: '当前数据可能已过期' })
    await expect(failure).toBeVisible()
    await expect(page.getByTestId('settings-message')).toContainText('已保存 1 项')
    await expect(page.getByTestId('settings-message')).not.toContainText('保存失败')
    await expect(page.getByTestId('settings-save')).toBeDisabled(); await expect(input).toHaveValue(String(next))
    await page.getByTestId('settings-form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect((await view(page.request)).values.signupBonusCredits).toBe(next)
    const fresh = (await audits(page.request)).filter(entry => !before.some(old => old.id === entry.id))
    expect(fresh).toHaveLength(1)
    expect(JSON.parse(fresh[0].detail)).toEqual({ signupBonusCredits: { from: original.values.signupBonusCredits, to: next } })
    broken = false; await failure.getByRole('button', { name: '重试', exact: true }).click()
    await expect(failure).toHaveCount(0); await expect(page.getByTestId('settings-save')).toContainText('没有修改')
    expect(posts).toBe(1)
  } finally {
    if (changed) await json(post(page.request, '/api/admin/settings', { values: { signupBonusCredits: original.values.signupBonusCredits } }))
  }
})
