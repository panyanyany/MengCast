import { describe, expect, it } from 'vitest'
import type { SignupCommand } from '#/server/accounts/signup-store'
import { planSignup } from '#/server/signup-policy'
import { ApiError } from '#/server/util'

const command: SignupCommand = {
  profile: { email: ' New@Example.com ', name: 'New', picture: 'avatar', googleSub: 'sub-1', country: null, locale: 'zh',
    referral: { code: 'INVITER2', ipHash: null },
    attribution: { source: 'search', medium: 'organic', campaign: 'launch', country: 'CN', device: 'mobile', json: '{"first":{}}' } },
  id: 'usr_new', now: '2026-01-01T00:00:00.000Z', admin: false,
  signupBonusCredits: 5, signupBonusValidDays: 3, deletedEmailHash: 'hashed-email',
}
const fresh = planSignup(command, { existing: null, returning: false })
const existing = { ...fresh.user, id: 'usr_old', email: 'old@example.com', name: 'Old', avatar_url: 'old-avatar', credits: 12, signup_source: 'direct', attribution: null }

/** 固定业务期望独立于政策实现，不以重复计算构造断言。 */
function errorCode(run: () => unknown) {
  try { run() } catch (error) { if (error instanceof ApiError) return [error.status, error.code]; throw error }
}

describe('注册身份及权益政策', () => {
  it('新用户归一化邮箱，生成稳定赠送及固定期限，并保留邀请', () => {
    expect(fresh).toMatchObject({ kind: 'new', user: { email: 'new@example.com', credits: 0, locale: 'zh', country: 'CN', signup_source: 'search', signup_campaign: 'launch' },
      bonus: { userId: 'usr_new', delta: 5, idempotencyKey: 'signup:usr_new', expiresAt: '2026-01-04T00:00:00.000Z' },
      referral: { code: 'INVITER2' } })
  })
  it('注销过的邮箱不赠送、不绑定邀请；零赠送不创建流水，零有效天数表示永久', () => {
    expect(planSignup(command, { existing: null, returning: true })).toMatchObject({ kind: 'new', bonus: null, referral: null })
    expect(planSignup({ ...command, signupBonusCredits: 0 }, { existing: null, returning: false })).toMatchObject({ bonus: null })
    expect(planSignup({ ...command, signupBonusValidDays: 0 }, { existing: null, returning: false })).toMatchObject({ bonus: { expiresAt: null } })
  })
  it('按 sub 定位的旧账号不改邮箱、余额或归因；null 保留资料', () => {
    const result = planSignup({ ...command, profile: { ...command.profile, name: null, picture: null } }, { existing, returning: false })
    expect(result).toEqual({ kind: 'existing', user: { ...existing, last_login_at: command.now } })
  })
  it('空字符串仍按原 COALESCE 语义覆盖；空 sub 的 dev 账号可以绑定', () => {
    expect(planSignup({ ...command, profile: { ...command.profile, name: '', picture: '' } }, {
      existing: { ...existing, google_sub: null }, returning: false,
    })).toMatchObject({ user: { name: '', avatar_url: '', google_sub: 'sub-1' } })
  })
  it('管理员名单只提升，移出名单不降级', () => {
    expect(planSignup({ ...command, admin: true }, { existing, returning: false })).toMatchObject({ user: { role: 'admin' } })
    expect(planSignup(command, { existing: { ...existing, role: 'admin' }, returning: false })).toMatchObject({ user: { role: 'admin' } })
  })
  it('不同非空 sub 拒绝，封禁优先于身份冲突；dev 不带 sub 仍可登录', () => {
    const other = { ...existing, google_sub: 'another' }
    expect(errorCode(() => planSignup(command, { existing: other, returning: false }))).toEqual([409, 'account_conflict'])
    expect(errorCode(() => planSignup(command, { existing: { ...other, status: 'banned' }, returning: false }))).toEqual([403, 'account_disabled'])
    expect(planSignup({ ...command, profile: { ...command.profile, googleSub: null } }, { existing: other, returning: false })).toMatchObject({ user: { google_sub: 'another' } })
  })
})
