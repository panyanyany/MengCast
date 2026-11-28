import { adminEmails } from '../auth-dependencies'
import { postChatMessage } from '../chat-notify'
import { resolveEmailConfig, type EmailConfiguration, type EmailDependencies } from '../email'
import type { NotificationDependencies } from '../notifications'
import type { PostgresConnection } from './database/postgres'
import { createPostgresEmailOutboxStore } from './database/email-outbox-store'
import { createPostgresNotificationQueryStore } from './database/notification-query-store'

/** 明确配置关闭渠道沿原政策执行；已配置渠道使用真实发送器，不提供成功占位能力。 */
export function createNativeNotifications(database: PostgresConnection & Parameters<typeof createPostgresEmailOutboxStore>[0], configuration: {
  email: EmailConfiguration
  adminEmails: string
  chatWebhookUrl: string | undefined
}): NotificationDependencies {
  const email: EmailDependencies = { store: createPostgresEmailOutboxStore(database),
    config: () => resolveEmailConfig(configuration.email) }
  return { query: createPostgresNotificationQueryStore(database), email,
    // 复用现大小写/空白/空项规则，保持重复邮箱由现有业务去重键处理。
    adminEmails: () => adminEmails({ ADMIN_EMAILS: configuration.adminEmails }),
    async chat(text) {
      if (configuration.chatWebhookUrl) await postChatMessage(configuration.chatWebhookUrl, text)
    },
  }
}
