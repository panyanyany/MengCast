import { isLocale } from '#/config/site'
import type { UserRow } from '../domain/rows'
import { isLocalDevAccess } from '../http'
import { ApiError, createId, isProduction, nowIso } from '../util'
import { createCloudflareRateLimit } from './rate-limit'

/** 必需限流器缺失是部署错误；不因开发环境或替身缺省而绕过限制。 */
export async function rateLimit(limiter: RateLimit | undefined, key: string) {
  const { success } = await createCloudflareRateLimit(limiter).limit(key)
  if (!success) throw new ApiError(429, 'rate_limited')
}

export async function audit(
  env: Env,
  admin: UserRow,
  action: string,
  targetType: string,
  targetId: string,
  detail?: unknown,
) {
  await env.DB.prepare(
    `INSERT INTO admin_audit (id, admin_user_id, action, target_type, target_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(createId('aud'), admin.id, action, targetType, targetId, detail === undefined ? null : JSON.stringify(detail), nowIso())
    .run()
}

/** Workers默认仍使用其可信边缘元数据，所有旧开发入口沿用同一政策。 */
export function isLocalDevRequest(c: { env: Env; req: { url: string; header(name: string): string | undefined } }) {
  return isLocalDevAccess(c.req, { production: isProduction(c.env), clientIp: c.req.header('cf-connecting-ip') ?? null })
}

// 记住用户最近使用的界面语言，交易邮件按它选择语言
export async function rememberLocale(env: Env, user: UserRow, locale: string | undefined) {
  if (isLocale(locale) && locale !== user.locale) {
    await env.DB.prepare('UPDATE users SET locale = ? WHERE id = ?').bind(locale, user.id).run()
  }
}
