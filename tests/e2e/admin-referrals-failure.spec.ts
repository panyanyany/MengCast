import { expect, test, type Page, type PlaywrightWorkerArgs } from '@playwright/test'
import { site } from '../../src/config/site'
import { ORIGIN, buyPackage, credits, devLogin, json, ledger, uniqueEmail, visitInvite } from './helpers'

// 真实邀请 cookie、注册、首单付款与奖励；不造后台成功响应。
async function fixture(page: Page, playwright: PlaywrightWorkerArgs['playwright']) {
  const inviter = await playwright.request.newContext({ baseURL: ORIGIN })
  const friend = await playwright.request.newContext({ baseURL: ORIGIN })
  try {
    const owner = await devLogin(inviter, uniqueEmail('read-inviter'))
    const before = await credits(inviter)
    const { code } = await json<{ code: string }>(inviter.get('/api/referral'))
    expect(await visitInvite(friend, code)).toContain('vt_ref=')
    const user = await devLogin(friend, uniqueEmail('read-invitee'))
    const orderId = await buyPackage(friend, 'starter')
    expect(await credits(inviter)).toBe(before + site.referralRewardCredits)
    expect((await ledger(inviter)).filter(entry => entry.reason === 'referral' && entry.ref_id === orderId)).toEqual([
      expect.objectContaining({ delta: site.referralRewardCredits }),
    ])
    await devLogin(page.request, 'admin@example.com')
    const data = await json<{ recent: { inviteeId: string; inviterId: string; status: string; orderId: string }[] }>(page.request.get('/api/admin/referrals?days=30'))
    expect(data.recent.find(row => row.inviteeId === user.id)).toMatchObject({ inviterId: owner.id, status: 'rewarded', orderId })
    return { user, owner, orderId }
  } finally { await inviter.dispose(); await friend.dispose() }
}

test('后台邀请排行首次故障：重试恢复本场真实首单奖励记录', async ({ page, playwright }) => {
  const { user, orderId } = await fixture(page, playwright)
  let fail = true
  await page.route('**/api/admin/referrals?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/referrals')
  await expect(page.getByRole('alert')).toContainText('加载失败')
  await expect(page.getByTestId('referral-totals')).toHaveCount(0)
  fail = false
  await expect(page.getByRole('button', { name: '重试', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '重试', exact: true }).click()
  const row = page.locator(`[data-invitee="${user.id}"]`)
  await expect(row).toContainText('已发奖励')
  await expect(row).toContainText(orderId)
})

test('后台邀请排行刷新故障：保留奖励记录和筛选，恢复真实读取', async ({ page, playwright }) => {
  const { user, orderId } = await fixture(page, playwright)
  let fail = false
  await page.route('**/api/admin/referrals?*', route => fail ? route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }) : route.continue())
  await page.goto('/admin/referrals')
  const row = page.locator(`[data-invitee="${user.id}"]`)
  await expect(row).toContainText(orderId)
  const before = await row.innerText()
  fail = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('当前数据可能已过期')
  expect(await row.innerText()).toBe(before)
  await expect(page.getByLabel('时间范围')).toHaveValue('30')
  fail = false
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(row).toContainText(orderId)
})
