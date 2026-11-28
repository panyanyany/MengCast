import { vi } from 'vitest'
import type { AdminAuditCommand, AdminAuditStore } from '../../src/server/admin-audit-store'
import type { EmailConfig, Mailer } from '../../src/server/email'
import type { MediaCleanupReportClaimCommand } from '../../src/server/media-cleanup-store'
import type { NotificationDependencies } from '../../src/server/notifications'
import { resolveTakedown } from '../../src/server/takedown-resolution'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import type { BusinessBackend } from './business-harness'
import { setupTakedownResolutionFixture, resolutionSnapshot } from './takedown-resolution-fixture'

export { resolutionSnapshot }
export type EffectsAuditIdentity = Pick<AdminAuditCommand, 'auditId' | 'now'>

/** 期望来自可信命令常量，不从实际审计行反推身份、时间或详情。 */
export function expectedResolutionAudit(identity: EffectsAuditIdentity, detail: unknown, overrides: {
  adminId?: string; reportId?: string; outcome?: 'removed' | 'rejected'
} = {}) {
  return {
    id: identity.auditId, admin_user_id: overrides.adminId ?? 'resolution-admin',
    action: `takedown.${overrides.outcome ?? 'removed'}`, target_type: 'takedown',
    target_id: overrides.reportId ?? 'resolution', detail: JSON.stringify(detail), created_at: identity.now,
  }
}

/** 只投影邮件的稳定业务字段；随机行ID及投递时间由既有邮件领域管理。 */
export function resolutionEmailView(row: Record<string, unknown>) {
  return {
    key: row.dedupe_key, template: row.template, to: row.to_email, userId: row.user_id,
    locale: row.locale, params: JSON.parse(String(row.params)), status: row.status, attempts: row.attempts,
  }
}

/** 在真实决议夹具上装配原生审计与完整通知依赖；不实现提交后effects编排。 */
export async function setupTakedownResolutionEffectsFixture(backend: BusinessBackend) {
  const base = await setupTakedownResolutionFixture(backend)
  const { h } = base
  try {
    const nativeAudit = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
    const nativeQuery = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
    const nativeOutbox = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
    const calls = { audit: 0, query: 0, enqueue: 0 }
    const events: string[] = []
    const errors: Array<{ stage: string; error: unknown; stack: string | undefined }> = []
    let configured = true
    let mailerError: Error | null = null
    /** 包裹实际原生调用，仅记录错误身份和顺序，不改持久结果或错误对象。 */
    async function actual<T>(stage: string, work: () => Promise<T>): Promise<T> {
      events.push(`${stage}:start`)
      try {
        const result = await work()
        events.push(`${stage}:done`)
        return result
      } catch (error) {
        errors.push({ stage, error, stack: error instanceof Error ? error.stack : undefined })
        events.push(`${stage}:error`)
        throw error
      }
    }
    const send = vi.fn(async (_message: Parameters<Mailer['send']>[0]) => actual('send', async () => {
      if (mailerError) throw mailerError
      return { messageId: 'effects-provider' }
    }))
    const config: EmailConfig = {
      mailer: { send }, from: { email: 'from@example.com', name: 'Fixture' },
      siteUrl: 'https://fixture.example', provider: 'resend',
    }
    const audit: AdminAuditStore = {
      append(command) {
        calls.audit++
        return actual('audit', () => nativeAudit.append(command))
      },
    }
    const notifications: NotificationDependencies = {
      query: {
        ...nativeQuery,
        activeRecipient(id) {
          calls.query++
          return actual('query', () => nativeQuery.activeRecipient(id))
        },
      },
      email: {
        store: {
          ...nativeOutbox,
          enqueue(command) {
            calls.enqueue++
            return actual('enqueue', () => nativeOutbox.enqueue(command))
          },
        },
        config: () => configured ? config : null,
      },
      adminEmails: () => [],
      chat: async () => {},
    }
    /** 故障只作用于本隔离库的真实INSERT，不伪造append/enqueue返回值。 */
    async function installInsertFailure(table: 'admin_audit' | 'email_outbox') {
      const guard = `effects_${table}`
      await h.database.execute(`CREATE TABLE ${guard}(ok INTEGER CONSTRAINT ${guard}_check CHECK(ok=1))`)
      if (h.d1) {
        await h.database.execute(`CREATE TRIGGER ${guard} BEFORE INSERT ON ${table}
          BEGIN INSERT INTO ${guard} VALUES(0); END`)
      } else {
        await h.database.execute(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN INSERT INTO ${guard} VALUES(0); RETURN NEW; END $$`)
        await h.database.execute(`CREATE TRIGGER ${guard} BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION ${guard}()`)
      }
    }
    /** 只解除夹具安装的对应故障；已提交审计、业务及对象状态保持。 */
    async function recoverInsert(table: 'admin_audit' | 'email_outbox') {
      await h.database.execute(`DROP TRIGGER effects_${table}${h.d1 ? '' : ` ON ${table}`}`)
    }
    return {
      ...base, deps: { audit, notifications }, calls, events, errors, send,
      before: await resolutionSnapshot(h),
      /** 每次均调用已接受领域服务，真实产生completed、existing或业务错误。 */
      resolve(overrides: Partial<MediaCleanupReportClaimCommand> = {}) {
        return resolveTakedown(base.dependencies, { ...base.command, ...overrides })
      },
      /** 稳定业务内容使用独立期望；原始行仍可用于完整持久字段断言。 */
      auditRows: () => h.database.query<Record<string, unknown>>('SELECT * FROM admin_audit ORDER BY id'),
      emailRows: () => h.database.query<Record<string, unknown>>('SELECT * FROM email_outbox ORDER BY dedupe_key'),
      configured(value: boolean) { configured = value },
      failMailer(error: Error | null) { mailerError = error },
      installInsertFailure, recoverInsert,
      /** PK故障由真实已有审计行触发，不将任意唯一错误当幂等成功。 */
      seedAudit(command: AdminAuditCommand) { return nativeAudit.append(command) },
    }
  } catch (error) {
    await h.close()
    throw error
  }
}
