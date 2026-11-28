import { checkConfig } from '../config-health'
import type { NativeConfiguration } from '../../runtime/native-config'

/** 仅显式投影已解析的普通配置；不枚举宿主资源，也不把配置声明当作连通探测。 */
export function nativeConfigIssues(configuration: NativeConfiguration, catalog: {
  packageIds: readonly string[]; planIds: readonly string[]; siteDomain: string
}, paymentOverride = '') {
  const payment = configuration.payment
  return checkConfig({ target: 'vps', bindings: [], ...catalog,
    vars: {
      DEPLOY_TARGET: configuration.public.target, APP_ENV: payment.APP_ENV,
      SITE_URL: configuration.public.siteUrl, API_URL: configuration.public.apiUrl,
      UMAMI_ORIGIN: configuration.umami.UMAMI_ORIGIN,
      R2_ENDPOINT: configuration.storage.endpoint, R2_BUCKET_NAME: configuration.storage.bucket,
      PAYMENT_PROVIDER: paymentOverride || payment.PAYMENT_PROVIDER,
      DODO_PRODUCTS: payment.DODO_PRODUCTS, DODO_ENVIRONMENT: payment.DODO_ENVIRONMENT,
      STRIPE_PRODUCTS: payment.STRIPE_PRODUCTS, STRIPE_ENVIRONMENT: configuration.webhooks.stripeEnvironment,
      WAFFO_PRODUCTS: payment.WAFFO_PRODUCTS, WAFFO_ENVIRONMENT: payment.WAFFO_ENVIRONMENT, WAFFO_STORE_ID: payment.WAFFO_STORE_ID,
      OUTPUT_MODERATION: configuration.outputModeration.OUTPUT_MODERATION,
      VIDEO_PROVIDER: configuration.video.VIDEO_PROVIDER, MODERATION_PROVIDER: configuration.moderation.MODERATION_PROVIDER,
      GOOGLE_CLIENT_ID: configuration.google.clientId ?? undefined,
      TURNSTILE_SITE_KEY: configuration.turnstile.TURNSTILE_SITE_KEY,
      ADMIN_EMAILS: configuration.notifications.adminEmails, EMAIL_FROM: configuration.notifications.email.from,
    },
    secrets: {
      DATABASE_URL: configuration.databaseUrl, REDIS_URL: configuration.redisUrl,
      R2_ACCESS_KEY_ID: configuration.storage.accessKeyId, R2_SECRET_ACCESS_KEY: configuration.storage.secretAccessKey,
      SESSION_SECRET: configuration.session.secret, GOOGLE_CLIENT_SECRET: configuration.google.oauth?.clientSecret,
      DODO_API_KEY: payment.DODO_API_KEY, DODO_WEBHOOK_SECRET: configuration.webhooks.dodoWebhookSecret,
      STRIPE_SECRET_KEY: payment.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: configuration.webhooks.stripeWebhookSecret,
      WAFFO_MERCHANT_ID: payment.WAFFO_MERCHANT_ID, WAFFO_PRIVATE_KEY: payment.WAFFO_PRIVATE_KEY,
      FAL_KEY: configuration.video.FAL_KEY, YIR_API_KEY: configuration.video.YIR_API_KEY, NANOAPI_API_KEY: configuration.video.NANOAPI_API_KEY,
      OPENAI_API_KEY: configuration.moderation.OPENAI_API_KEY, TURNSTILE_SECRET_KEY: configuration.turnstile.TURNSTILE_SECRET_KEY,
      RESEND_API_KEY: configuration.notifications.email.resendApiKey, PAYMENT_NOTIFY_WEBHOOK_URL: configuration.notifications.chatWebhookUrl,
    },
  })
}
