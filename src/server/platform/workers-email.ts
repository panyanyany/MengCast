import { site } from '#/config/site'
import { resolveEmailConfig, type EmailConfig, type EmailDependencies } from '../email'
import { createD1EmailOutboxStore } from './database/email-outbox-store'

/** Workers保留Resend优先、Cloudflare绑定其次的既有配置规则。 */
export function workersEmailConfig(env: Env): EmailConfig | null {
  const resend = resolveEmailConfig({ from: env.EMAIL_FROM, siteUrl: env.SITE_URL, resendApiKey: env.RESEND_API_KEY })
  if (resend) return resend
  const from = env.EMAIL_FROM?.trim()
  return from && env.EMAIL ? { from: { email: from, name: site.brandName }, siteUrl: env.SITE_URL,
    mailer: env.EMAIL, provider: 'cloudflare' } : null
}

/** 配置逐次解析，发件箱始终为当前Workers绑定，不在共用邮件服务中选平台。 */
export function createWorkersEmailDependencies(env: Env): EmailDependencies {
  return { store: createD1EmailOutboxStore(env.DB), config: () => workersEmailConfig(env) }
}
