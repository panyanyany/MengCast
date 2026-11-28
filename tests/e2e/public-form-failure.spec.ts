import { expect, test, type Page } from '@playwright/test'
import { content, uniqueEmail } from './helpers'

/** 匿名表单仍需可信配置；输入和运输故障通过实际页面及API恢复验证。 */
async function fill(page: Page, kind: 'contact' | 'report') {
  const text = content.en[kind]
  const email = uniqueEmail(`form-${kind}`)
  await page.getByLabel(text.email, { exact: true }).fill(email)
  if (kind === 'contact') {
    await page.getByLabel(content.en.contact.message, { exact: true }).fill('Please help with my account settings.')
  } else {
    await page.locator('[name=name]').fill('Example Reporter')
    await page.locator('[name=contentRef]').fill('A video posted without permission')
    await page.locator('[name=attest]').check()
  }
  return email
}

for (const kind of ['contact', 'report'] as const) {
  const endpoint = kind === 'contact' ? '/api/contact' : '/api/takedowns'
  const sent = kind === 'contact' ? 'contact-sent' : 'report-sent'
  test(`公开${kind}表单配置故障：暂停提交，恢复后保留输入`, async ({ page }) => {
    let unavailable = true
    await page.route('**/api/me', route => unavailable
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto(`/${kind}`)
    const failure = page.getByTestId('session-failure')
    await expect(failure).toBeVisible()
    const email = await fill(page, kind)
    await expect(page.locator('form button[type=submit]')).toBeDisabled()
    unavailable = false
    await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
    await expect(failure).toHaveCount(0)
    await expect(page.getByLabel(content.en[kind].email, { exact: true })).toHaveValue(email)
    await expect(page.locator('form button[type=submit]')).toBeEnabled()
  })

  test(`公开${kind}表单提交故障：不误报成功，保留输入后真实重试`, async ({ page }) => {
    let unavailable = true
    await page.route(`**${endpoint}`, route => unavailable
      ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
    await page.goto(`/${kind}`)
    await expect(page.getByTestId('nav-sign-in').first()).toBeVisible()
    const email = await fill(page, kind)
    const submit = page.locator('form button[type=submit]')
    await submit.click()
    await expect(page.locator('form [role=alert]')).toContainText(content.en.errors.internal_error!)
    await expect(page.getByTestId(sent)).toHaveCount(0)
    await expect(page.getByLabel(content.en[kind].email, { exact: true })).toHaveValue(email)
    unavailable = false
    const committed = page.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === 'POST')
    await submit.click()
    expect((await committed).status()).toBe(201)
    await expect(page.getByTestId(sent)).toBeVisible()
    if (kind === 'report') await expect(page.getByTestId(sent)).toContainText(/tdr_[A-Za-z0-9_-]+/)
  })
}
