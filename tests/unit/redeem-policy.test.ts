import { describe, expect, it } from 'vitest'
import { planRedeem, redeemRejection } from '#/server/redeem-policy'
import type { RedeemCodeRow } from '#/server/redeem-store'

const now = '2026-10-27T00:00:00.000Z'
const row: RedeemCodeRow = { code: 'LAUNCH2026', batch_id: 'batch', credits: 17, max_uses: 2, used_count: 1,
  credit_valid_days: 7, expires_at: '2026-11-01T00:00:00.000Z', disabled_at: null, note: '活动' }
const command = { userId: 'owner', code: 'LAUNCH2026', now }

describe('兑换权益政策', () => {
  it('固定时间决定权益到期；兑换码截止不截断已领积分有效期', () => {
    expect(planRedeem(command, { row, redeemed: false })).toEqual({
      result: { credits: 17, expiresAt: '2026-11-03T00:00:00.000Z' },
      ledger: { userId: 'owner', delta: 17, reason: 'redeem', refId: 'LAUNCH2026',
        idempotencyKey: 'redeem:LAUNCH2026:owner', note: 'batch', expiresAt: '2026-11-03T00:00:00.000Z' },
    })
  })
  it('不设积分有效天数时永久有效；重规划保持同业务幂等键', () => {
    expect(planRedeem(command, { row: { ...row, credit_valid_days: null }, redeemed: false }))
      .toMatchObject({ result: { expiresAt: null }, ledger: { idempotencyKey: 'redeem:LAUNCH2026:owner', expiresAt: null } })
  })
  it.each([null, { ...row, disabled_at: now }, { ...row, expires_at: now }, { ...row, expires_at: '2026-01-01' }])(
    '不存在、停用或到达截止时间优先于重复及耗尽：%j', unavailable => {
      const error = redeemRejection(unavailable, true, now)
      expect(error).toMatchObject({ status: 400, code: 'invalid_code' })
      expect(() => planRedeem(command, { row: unavailable, redeemed: true })).toThrowError(expect.objectContaining({ status: 400, code: 'invalid_code' }))
    },
  )
  it('本人已兑换优先于名额耗尽；最后一个名额尚可使用', () => {
    expect(redeemRejection({ ...row, used_count: 2 }, true, now)).toMatchObject({ status: 409, code: 'already_redeemed' })
    expect(redeemRejection({ ...row, used_count: 2 }, false, now)).toMatchObject({ status: 409, code: 'code_used_up' })
    expect(redeemRejection(row, false, now)).toBeNull()
  })
})
