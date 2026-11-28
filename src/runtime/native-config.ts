import { resolvePublicBuildConfiguration, type PublicBuildConfiguration } from '../shared/public-configuration'
import { createPublicUrls, publicOrigin } from '../shared/urls'
import { isWeakSessionSecret } from '../server/config-health'
import type { PaymentConfiguration } from '../server/payments'
import type { VideoConfiguration } from '../server/video'
import type { ModerationConfiguration } from '../server/moderation'
import type { TurnstileConfiguration } from '../server/turnstile'
import type { UmamiConfiguration } from '../server/umami'
import type { EmailConfiguration } from '../server/email'
import type { GoogleOAuthConfig } from '../server/google'
import type { WebhookRouteDependencies } from '../server/routes/webhooks'
import { choice, postgresConnectionUrl, redisConnectionUrl, integer, nativeListener, NativeConfigurationError, optional, required, type NativeConfigurationInput } from './native-config-values'

interface Limit { count: number; seconds: number }
export interface NativeRuntimeOptions {
  project: string
  listen: { host: string; port: number }
  limits: { auth: Limit; upload: Limit; generation: Limit; diagnostics: Limit }
}
export interface NativeConfiguration {
  public: Readonly<PublicBuildConfiguration>
  production: boolean
  project: string
  listen: { host: string; port: number }
  limits: NativeRuntimeOptions['limits']
  databaseUrl: string
  redisUrl: string
  storage: { endpoint: string; bucket: string; region: 'auto'; accessKeyId: string; secretAccessKey: string }
  session: { secret: string; cookieName: 'sid' | '__Host-sid'; secureCookie: boolean }
  payment: PaymentConfiguration
  video: VideoConfiguration
  outputModeration: { OUTPUT_MODERATION: string; APP_ENV: string }
  moderation: ModerationConfiguration
  turnstile: TurnstileConfiguration
  webhooks: Pick<WebhookRouteDependencies, 'dodoWebhookSecret' | 'stripeWebhookSecret' | 'stripeEnvironment'>
  google: { clientId: string | null; oauth: GoogleOAuthConfig | null }
  umami: UmamiConfiguration
  notifications: { email: EmailConfiguration; adminEmails: string; chatWebhookUrl: string | undefined }
  trustedOrigins: readonly string[]
}

/** 只解析启动数据，不导入Node资源工厂、不读process.env，也不生成虚假的健康诊断。 */
export function parseNativeConfiguration(input: NativeConfigurationInput, runtime: NativeRuntimeOptions): Readonly<NativeConfiguration> {
  if (required(input, 'DEPLOY_TARGET') !== 'vps') throw new NativeConfigurationError('DEPLOY_TARGET', 'vps required')
  let publicConfiguration: Readonly<PublicBuildConfiguration>
  try { publicConfiguration = resolvePublicBuildConfiguration({ DEPLOY_TARGET: 'vps', SITE_URL: required(input, 'SITE_URL'), API_URL: required(input, 'API_URL') }) }
  catch (error) {
    if (error instanceof NativeConfigurationError) throw error
    throw new NativeConfigurationError('SITE_URL/API_URL', 'distinct valid public origins required')
  }
  const appEnv = choice(input, 'APP_ENV', ['development', 'staging', 'production'])
  const production = appEnv !== 'development'
  if (production && [publicConfiguration.siteUrl, publicConfiguration.apiUrl].some(value => !value.startsWith('https://'))) {
    throw new NativeConfigurationError('SITE_URL/API_URL', 'HTTPS required in production')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(runtime.project)) throw new NativeConfigurationError('project', 'invalid namespace')
  const listen = nativeListener(runtime.listen.host, runtime.listen.port)
  const limits = Object.fromEntries(Object.entries(runtime.limits).map(([key, limit]) => [key, {
    count: integer(`limits.${key}.count`, limit.count, 1_000_000), seconds: integer(`limits.${key}.seconds`, limit.seconds, 86_400),
  }]))
  // 明确四个策略，不能用不完整字典或Env绑定补成看似完整的宿主。
  const policy = (key: keyof NativeRuntimeOptions['limits']): Limit => {
    const value = limits[key]
    if (!value) throw new NativeConfigurationError(`limits.${key}`, 'required')
    return value
  }
  const secret = required(input, 'SESSION_SECRET')
  if (isWeakSessionSecret(secret)) throw new NativeConfigurationError('SESSION_SECRET', 'strong random secret required')
  const paymentProvider = choice(input, 'PAYMENT_PROVIDER', ['mock', 'dodo', 'stripe', 'waffo'])
  const videoProvider = choice(input, 'VIDEO_PROVIDER', ['mock', 'fal', 'yir', 'nanoapi'])
  const moderationProvider = choice(input, 'MODERATION_PROVIDER', ['none', 'mock', 'openai'])
  if (production && [paymentProvider, videoProvider, moderationProvider].includes('mock')) throw new NativeConfigurationError('providers', 'mock forbidden in production')
  const outputModeration = optional(input, 'OUTPUT_MODERATION') ?? 'off'
  if (!['off','frames','mock'].includes(outputModeration) || production && outputModeration === 'mock') throw new NativeConfigurationError('OUTPUT_MODERATION','invalid mode')
  if (outputModeration === 'frames' && moderationProvider === 'none') throw new NativeConfigurationError('MODERATION_PROVIDER','output review requires image moderation')
  let endpoint: string
  try { endpoint = publicOrigin(required(input, 'R2_ENDPOINT')) }
  catch (error) {
    if (error instanceof NativeConfigurationError) throw error
    throw new NativeConfigurationError('R2_ENDPOINT', 'valid HTTP origin required')
  }
  if (production && !endpoint.startsWith('https://')) throw new NativeConfigurationError('R2_ENDPOINT', 'HTTPS required in production')
  const bucket = required(input, 'R2_BUCKET_NAME')
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new NativeConfigurationError('R2_BUCKET_NAME', 'invalid bucket name')
  const clientId = optional(input, 'GOOGLE_CLIENT_ID'), clientSecret = optional(input, 'GOOGLE_CLIENT_SECRET')
  if (clientSecret && !clientId) throw new NativeConfigurationError('GOOGLE_CLIENT_ID', 'required with client secret')
  const turnstile = { TURNSTILE_SITE_KEY: optional(input, 'TURNSTILE_SITE_KEY'), TURNSTILE_SECRET_KEY: optional(input, 'TURNSTILE_SECRET_KEY') }
  if (Boolean(turnstile.TURNSTILE_SITE_KEY) !== Boolean(turnstile.TURNSTILE_SECRET_KEY)) throw new NativeConfigurationError('TURNSTILE_SITE_KEY/TURNSTILE_SECRET_KEY', 'paired configuration required')
  const umamiOrigin = optional(input, 'UMAMI_ORIGIN')
  if (umamiOrigin) {
    try { if (!publicOrigin(umamiOrigin).startsWith('https://')) throw new Error('HTTPS required') }
    catch { throw new NativeConfigurationError('UMAMI_ORIGIN', 'valid HTTPS origin required') }
  }
  const urls = createPublicUrls(publicConfiguration), secureCookie = publicConfiguration.apiUrl.startsWith('https://')
  return Object.freeze<NativeConfiguration>({ public: publicConfiguration, production, project: runtime.project,
    listen,
    limits: { auth: policy('auth'), upload: policy('upload'), generation: policy('generation'), diagnostics: policy('diagnostics') },
    databaseUrl: postgresConnectionUrl(input), redisUrl: redisConnectionUrl(input),
    storage: { endpoint, bucket, region: 'auto', accessKeyId: required(input, 'R2_ACCESS_KEY_ID'), secretAccessKey: required(input, 'R2_SECRET_ACCESS_KEY') },
    session: { secret, cookieName: secureCookie ? '__Host-sid' : 'sid', secureCookie },
    outputModeration: { OUTPUT_MODERATION: outputModeration, APP_ENV: appEnv },
    payment: { APP_ENV: appEnv, PAYMENT_PROVIDER: paymentProvider,
      DODO_API_KEY: optional(input, 'DODO_API_KEY'), DODO_ENVIRONMENT: optional(input, 'DODO_ENVIRONMENT'), DODO_PRODUCTS: optional(input, 'DODO_PRODUCTS'),
      STRIPE_SECRET_KEY: optional(input, 'STRIPE_SECRET_KEY'), STRIPE_PRODUCTS: optional(input, 'STRIPE_PRODUCTS'),
      WAFFO_MERCHANT_ID: optional(input, 'WAFFO_MERCHANT_ID'), WAFFO_PRIVATE_KEY: optional(input, 'WAFFO_PRIVATE_KEY'), WAFFO_PRODUCTS: optional(input, 'WAFFO_PRODUCTS'),
      WAFFO_STORE_ID: optional(input, 'WAFFO_STORE_ID'), WAFFO_ENVIRONMENT: optional(input, 'WAFFO_ENVIRONMENT') },
    video: { APP_ENV: appEnv, VIDEO_PROVIDER: videoProvider, SITE_URL: publicConfiguration.apiUrl,
      FAL_KEY: optional(input, 'FAL_KEY'), YIR_API_KEY: optional(input, 'YIR_API_KEY'), NANOAPI_API_KEY: optional(input, 'NANOAPI_API_KEY') },
    moderation: { APP_ENV: appEnv, MODERATION_PROVIDER: moderationProvider, OPENAI_API_KEY: optional(input, 'OPENAI_API_KEY') }, turnstile,
    webhooks: { dodoWebhookSecret: optional(input, 'DODO_WEBHOOK_SECRET'), stripeWebhookSecret: optional(input, 'STRIPE_WEBHOOK_SECRET'), stripeEnvironment: optional(input, 'STRIPE_ENVIRONMENT') },
    google: { clientId: clientId ?? null, oauth: clientId && clientSecret ? { clientId, clientSecret, redirectUri: urls.oauthCallback() } : null },
    notifications: { email: { from: optional(input, 'EMAIL_FROM'), siteUrl: publicConfiguration.siteUrl, resendApiKey: optional(input, 'RESEND_API_KEY') },
      adminEmails: optional(input, 'ADMIN_EMAILS') ?? '', chatWebhookUrl: optional(input, 'PAYMENT_NOTIFY_WEBHOOK_URL') },
    umami: { APP_ENV: appEnv, UMAMI_ORIGIN: umamiOrigin ? publicOrigin(umamiOrigin) : undefined },
    trustedOrigins: Object.freeze([...new Set([publicConfiguration.siteUrl, publicConfiguration.apiUrl])]),
  })
}
