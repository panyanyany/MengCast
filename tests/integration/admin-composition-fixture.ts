import type { AdminRouteDependencies } from '../../src/server/admin'
import { getSettings } from '../../src/server/settings'
import { notifyGenerationFinished, notifyOrderPaid } from '../../src/server/notifications'
import { createPaymentStore } from '../../src/server/platform/database/payment-store'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { site } from '../../src/config/site'
import { sha256Hex } from '../../src/server/util'
import { createD1AdminUserQueryStore, createPostgresAdminUserQueryStore } from '../../src/server/platform/database/admin-user-query-store'
import { createD1AdminOrderQueryStore, createPostgresAdminOrderQueryStore } from '../../src/server/platform/database/admin-order-query-store'
import { createD1AdminGenerationQueryStore, createPostgresAdminGenerationQueryStore } from '../../src/server/platform/database/admin-generation-query-store'
import { createD1AdminTakedownQueryStore, createPostgresAdminTakedownQueryStore } from '../../src/server/platform/database/admin-takedown-query-store'
import { createD1AdminEmailQueryStore, createPostgresAdminEmailQueryStore } from '../../src/server/platform/database/admin-email-query-store'
import { createD1AdminStatsStore, createPostgresAdminStatsStore } from '../../src/server/platform/database/admin-stats-store'
import { createD1AdminReportQueryStore, createPostgresAdminReportQueryStore, createD1AdminOrderExportQueryStore, createPostgresAdminOrderExportQueryStore } from '../../src/server/platform/database/admin-report-query-store'
import { createD1AdminRedeemQueryStore, createPostgresAdminRedeemQueryStore } from '../../src/server/platform/database/admin-redeem-query-store'
import { createD1AdminReferralQueryStore, createPostgresAdminReferralQueryStore } from '../../src/server/platform/database/admin-referral-query-store'
import { createD1AdminAuditStore, createPostgresAdminAuditStore } from '../../src/server/platform/database/admin-audit-store'
import { createD1AdminOperationsStore, createPostgresAdminOperationsStore, createD1AdminMessageStateStore, createPostgresAdminMessageStateStore } from '../../src/server/platform/database/admin-operations-store'
import { createD1ReconcileStore, createPostgresReconcileStore } from '../../src/server/platform/database/reconcile-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { createD1CleanupRefundIdentityStore, createPostgresCleanupRefundIdentityStore } from '../../src/server/platform/database/cleanup-refund-identity-store'
import { createD1MediaCleanupQueryStore, createPostgresMediaCleanupQueryStore } from '../../src/server/platform/database/media-cleanup-query-store'
import { createD1SettingsStore, createPostgresSettingsStore } from '../../src/server/platform/database/settings-store'
import { createD1SessionStore } from '../../src/server/platform/database/d1-session-store'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { createD1AdminAdjustmentStore, createD1AdminMarkPaidStore } from '../../src/server/platform/database/d1-admin-credit-store'
import { createPostgresAdminAdjustmentStore, createPostgresAdminMarkPaidStore } from '../../src/server/platform/database/postgres-admin-credit-store'
import { createD1AdminUserMutationStore } from '../../src/server/platform/database/d1-admin-user-mutation-store'
import { createPostgresAdminUserMutationStore } from '../../src/server/platform/database/postgres-admin-user-mutation-store'
import { createD1AdminRedeemStore } from '../../src/server/platform/database/d1-admin-redeem-store'
import { createPostgresAdminRedeemStore } from '../../src/server/platform/database/postgres-admin-redeem-store'
import { createD1RefundStore } from '../../src/server/platform/database/d1-refund-store'
import { createPostgresRefundStore } from '../../src/server/platform/database/postgres-refund-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1MediaCleanupReportStore } from '../../src/server/platform/database/d1-media-cleanup-report-store'
import { createPostgresMediaCleanupReportStore } from '../../src/server/platform/database/postgres-media-cleanup-report-store'
import { createD1MediaCleanupCaptureStore } from '../../src/server/platform/database/d1-media-cleanup-capture-store'
import { createPostgresMediaCleanupCaptureStore } from '../../src/server/platform/database/postgres-media-cleanup-capture-store'
import { createD1MediaCleanupFinishStore } from '../../src/server/platform/database/d1-media-cleanup-finish-store'
import { createPostgresMediaCleanupFinishStore } from '../../src/server/platform/database/postgres-media-cleanup-finish-store'
import { createD1SettingsSaveStore } from '../../src/server/platform/database/d1-settings-save-store'
import { createPostgresSettingsSaveStore } from '../../src/server/platform/database/postgres-settings-save-store'

/** 仅组装现有原生store；对象/通知运输边界显式注入，不伪造D1或业务结果。 */
export async function setupAdminComposition(backend: BusinessBackend) {
  const h = await createBusinessHarness(backend)
  try {
    const adminUserQueryStore = h.d1 ? createD1AdminUserQueryStore(h.d1) : createPostgresAdminUserQueryStore(h.pool!)
    const adminOrderQueryStore = h.d1 ? createD1AdminOrderQueryStore(h.d1) : createPostgresAdminOrderQueryStore(h.pool!)
    const adminGenerationQueryStore = h.d1 ? createD1AdminGenerationQueryStore(h.d1) : createPostgresAdminGenerationQueryStore(h.pool!)
    const adminTakedownQueryStore = h.d1 ? createD1AdminTakedownQueryStore(h.d1) : createPostgresAdminTakedownQueryStore(h.pool!)
    const adminEmailQueryStore = h.d1 ? createD1AdminEmailQueryStore(h.d1) : createPostgresAdminEmailQueryStore(h.pool!)
    const adminStatsStore = h.d1 ? createD1AdminStatsStore(h.d1) : createPostgresAdminStatsStore(h.pool!)
    const adminReportQueryStore = h.d1 ? createD1AdminReportQueryStore(h.d1) : createPostgresAdminReportQueryStore(h.pool!)
    const adminOrderExportQueryStore = h.d1 ? createD1AdminOrderExportQueryStore(h.d1) : createPostgresAdminOrderExportQueryStore(h.pool!)
    const adminRedeemQueryStore = h.d1 ? createD1AdminRedeemQueryStore(h.d1) : createPostgresAdminRedeemQueryStore(h.pool!)
    const adminReferralQueryStore = h.d1 ? createD1AdminReferralQueryStore(h.d1) : createPostgresAdminReferralQueryStore(h.pool!)
    const adminAuditStore = h.d1 ? createD1AdminAuditStore(h.d1) : createPostgresAdminAuditStore(h.pool!)
    const adminOperationsStore = h.d1 ? createD1AdminOperationsStore(h.d1) : createPostgresAdminOperationsStore(h.pool!)
    const adminMessageStateStore = h.d1 ? createD1AdminMessageStateStore(h.d1) : createPostgresAdminMessageStateStore(h.pool!)
    const reconcileStore = h.d1 ? createD1ReconcileStore(h.d1) : createPostgresReconcileStore(h.pool!)
    const notificationQueryStore = h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!)
    const emailOutboxStore = h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!)
    const cleanupRefundIdentityStore = h.d1 ? createD1CleanupRefundIdentityStore(h.d1) : createPostgresCleanupRefundIdentityStore(h.pool!)
    const mediaCleanupQueryStore = h.d1 ? createD1MediaCleanupQueryStore(h.d1) : createPostgresMediaCleanupQueryStore(h.pool!)
    const settingsStore = h.d1 ? createD1SettingsStore(h.d1) : createPostgresSettingsStore(h.pool!)
    const sessionStore = h.d1 ? createD1SessionStore(h.d1) : createPostgresSessionStore(h.pool!)
    const adminAdjustmentStore = h.d1 ? createD1AdminAdjustmentStore(h.d1) : createPostgresAdminAdjustmentStore(h.pool!)
    const adminMarkPaidStore = h.d1 ? createD1AdminMarkPaidStore(h.d1) : createPostgresAdminMarkPaidStore(h.pool!)
    const adminUserMutationStore = h.d1 ? createD1AdminUserMutationStore(h.d1) : createPostgresAdminUserMutationStore(h.pool!)
    const adminRedeemStore = h.d1 ? createD1AdminRedeemStore(h.d1) : createPostgresAdminRedeemStore(h.pool!)
    const refundStore = h.d1 ? createD1RefundStore(h.d1) : createPostgresRefundStore(h.pool!)
    const generationFailureStore = h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!)
    const mediaCleanupReportStore = h.d1 ? createD1MediaCleanupReportStore(h.d1) : createPostgresMediaCleanupReportStore(h.pool!)
    const mediaCleanupCaptureStore = h.d1 ? createD1MediaCleanupCaptureStore(h.d1) : createPostgresMediaCleanupCaptureStore(h.pool!)
    const mediaCleanupFinishStore = h.d1 ? createD1MediaCleanupFinishStore(h.d1) : createPostgresMediaCleanupFinishStore(h.pool!)
    const settingsSaveStore = h.d1 ? createD1SettingsSaveStore(h.d1) : createPostgresSettingsSaveStore(h.pool!)
    const cache = { get: async () => null, put: async () => {}, delete: async () => {} }
    const readSettings = () => getSettings({ store: settingsStore, cache })
    const email = { store: emailOutboxStore, config: () => null }
    const notifications = { query: notificationQueryStore, email, adminEmails: () => [], chat: async () => {} }
    const notifyPaid = (id: string) => notifyOrderPaid(notifications, id)
    const objects = { get: async () => null, delete: async () => {} }
    const payment = { store: createPaymentStore(h.d1 ? { backend: 'd1', database: h.d1 } : { backend: 'postgres', pool: h.pool! }),
      siteDomain: 'example.com', expectedProductId: () => null, referralCredits: async () => 0, notifyPaid, refunds: refundStore }
    const deps: AdminRouteDependencies = {
      users: { query: adminUserQueryStore, mutation: { mutations: adminUserMutationStore, adjustment: adminAdjustmentStore } },
      orders: { query: adminOrderQueryStore,
        actions: { orders: adminOrderQueryStore, markPaid: { store: adminMarkPaidStore, notifyPaid },
          reconcile: { store: reconcileStore, providerFor: () => null, payment }, audit: adminAuditStore },
        refunds: { orders: adminOrderQueryStore, refunds: refundStore, audit: adminAuditStore, providerFor: () => null } },
      reports: { reports: adminReportQueryStore, orders: adminOrderExportQueryStore },
      redeem: { query: adminRedeemQueryStore, write: adminRedeemStore },
      referrals: { store: adminReferralQueryStore },
      settings: { store: settingsStore, save: settingsSaveStore, paymentProvider: '', providerProblems: () => [] },
      probes: { audit: adminAuditStore, probe: { cache, email: () => null, paymentOverride: async () => '', secrets: {},
        storage: { put: async () => {}, head: async () => null, delete: async () => {} },
        labels: { storage: 'test', kv: 'test', email: 'test', payment: 'test', video: 'test', moderation: 'test' },
        providers: { payment: async () => ({ status: 'skipped', message: 'unconfigured' }),
          video: async () => ({ status: 'skipped', message: 'unconfigured' }), moderation: async () => ({ status: 'skipped', message: 'unconfigured' }) } } },
      stats: { store: adminStatsStore, readSettings, configSummary: () => [] },
      generations: { query: { store: adminGenerationQueryStore, serveObject: async () => new Response(null, { status: 404 }) },
        actions: { failure: { store: generationFailureStore, notifyFinished: id => notifyGenerationFinished(notifications, id) }, audit: adminAuditStore } },
      takedowns: { query: { store: adminTakedownQueryStore }, actions: {
        resolution: { claims: mediaCleanupReportStore, query: mediaCleanupQueryStore, capture: mediaCleanupCaptureStore,
          refund: { identity: cleanupRefundIdentityStore, failure: generationFailureStore, history: generationFailureStore }, finish: mediaCleanupFinishStore, objects },
        effects: { audit: adminAuditStore, notifications } } },
      operations: { read: adminOperationsStore, state: adminMessageStateStore },
      emails: { query: { store: adminEmailQueryStore, emailConfigured: () => false }, actions: { email, audit: adminAuditStore } },
    }
    for (const [id, role] of [['admin', 'admin'], ['member', 'user']]) {
      await h.database.execute(`INSERT INTO users(id,email,role,created_at) VALUES (${h.backend === 'd1' ? '?,?,?,?' : '$1,$2,$3,$4'})`, [id!, `${id}@example.com`, role!, '2020'])
      await sessionStore.create({ id: await sha256Hex(id!), userId: id!, expiresAt: '2099', createdAt: '2026', userAgent: null, ip: null })
    }
    await h.database.execute("INSERT INTO contact_messages(id,email,topic,message,status,created_at) VALUES ('message','m@example.com','help','body','open','2020')")
    await h.database.execute(`INSERT INTO orders(id,user_id,provider,package_id,credits,amount_cents,currency,created_at,updated_at)
      VALUES ('pending-order','member','mock',${h.backend === 'd1' ? '?' : '$1'},10,100,'USD','2020','2020')`, [site.packages[0]!.id])
    await h.database.execute("INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,status,provider,created_at,updated_at) VALUES ('terminal-generation','member','default','short',5,0,'missing-upload','succeeded','mock','2020','2020')")
    return { ...h, deps, sessions: sessionStore }
  } catch (error) { await h.close(); throw error }
}
