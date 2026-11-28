import { workersReadiness } from './platform/workers-readiness'
import { createSessionRoutes } from './platform/workers-session-routes'
import { adminRoutes } from './platform/workers-admin-routes'
import { authRoutes } from './platform/workers-auth-routes'
import { generationCreateRoutes } from './platform/workers-generation-create-routes'
import { generationRoutes } from './platform/workers-generations-routes'
import { creditRoutes } from './platform/workers-credits-routes'
import { checkoutRoutes } from './platform/workers-checkout-routes'
import { subscriptionRoutes } from './platform/workers-subscriptions-routes'
import { orderRoutes } from './platform/workers-orders-routes'
import { mockPaymentRoutes } from './platform/workers-mock-payments-routes'
import { webhookRoutes } from './platform/workers-webhooks-routes'
import { contactRoutes } from './platform/workers-contact-routes'
import { accountRoutes } from './platform/workers-account-routes'
import { devMaintenanceRoutes } from './platform/workers-dev-maintenance-routes'
import { diagnosticsRoutes } from './platform/workers-diagnostics-routes'
import { mediaRoutes } from './platform/workers-media-routes'
import { loadSessionUser } from './platform/workers-auth'
import { seoRoutes } from './platform/workers-seo-routes'

import { createApp } from './http-application'
export { createApp } from './http-application'

// 默认 Workers 与原生入口使用相同完整注册顺序；绑定仅在请求到达后读取。
export const app = createApp({
  health: c => workersReadiness(c.env.DB),
  routers: {
    diagnostics: diagnosticsRoutes, session: createSessionRoutes(), auth: authRoutes,
    generationCreate: generationCreateRoutes, generations: generationRoutes, credits: creditRoutes,
    checkout: checkoutRoutes, subscriptions: subscriptionRoutes, orders: orderRoutes,
    mockPayments: mockPaymentRoutes, webhooks: webhookRoutes, contact: contactRoutes,
    account: accountRoutes, devMaintenance: devMaintenanceRoutes, admin: adminRoutes, seo: seoRoutes, media: mediaRoutes,
  },
  security: c => ({ trustedOrigins: [new URL(c.req.url).origin, new URL(c.env.SITE_URL).origin],
    readSession: () => loadSessionUser(c) }),
})
