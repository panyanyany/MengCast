import type { SignupCommand, SignupPlan, SignupSnapshot } from './accounts/signup-store'
import { ApiError } from './util'

/** 只决定身份和注册权益；快照、时间及运营配置由事务入口提供。 */
export function planSignup(command: SignupCommand, snapshot: SignupSnapshot): SignupPlan {
  const { profile, now, admin } = command
  const existing = snapshot.existing
  if (existing) {
    if (existing.status !== 'active') throw new ApiError(403, 'account_disabled')
    if (profile.googleSub && existing.google_sub && existing.google_sub !== profile.googleSub) {
      throw new ApiError(409, 'account_conflict')
    }
    // 已绑定 sub 的邮箱保持不变；null 不覆盖资料，管理员只提升不降级。
    return { kind: 'existing', user: { ...existing,
      name: profile.name ?? existing.name, avatar_url: profile.picture ?? existing.avatar_url,
      google_sub: existing.google_sub ?? profile.googleSub,
      role: admin ? 'admin' : existing.role, last_login_at: now,
    } }
  }
  const user = {
    id: command.id, email: profile.email.trim().toLowerCase(), name: profile.name,
    avatar_url: profile.picture, google_sub: profile.googleSub, role: admin ? 'admin' as const : 'user' as const,
    status: 'active' as const, credits: 0, locale: profile.locale,
    country: profile.country ?? profile.attribution?.country ?? null,
    signup_source: profile.attribution?.source ?? null, signup_medium: profile.attribution?.medium ?? null,
    signup_campaign: profile.attribution?.campaign ?? null, signup_device: profile.attribution?.device ?? null,
    attribution: profile.attribution?.json ?? null, created_at: now, last_login_at: now,
  }
  // 注销哈希命中时，重新注册不再领赠送或绑定邀请人。
  return { kind: 'new', user, referral: snapshot.returning ? null : profile.referral ?? null,
    bonus: !snapshot.returning && command.signupBonusCredits > 0 ? {
      userId: user.id, delta: command.signupBonusCredits, reason: 'signup_bonus', idempotencyKey: `signup:${user.id}`,
      expiresAt: command.signupBonusValidDays > 0
        ? new Date(Date.parse(now) + command.signupBonusValidDays * 86400_000).toISOString() : null,
    } : null,
  }
}
