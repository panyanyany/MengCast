// 可选 secret：没写进 .env 时 `pnpm cf:types` 不会生成它们，这里补上类型
interface Env {
  // VPS专用私有配置；Workers未配置时保持可选。
  DATABASE_URL?: string
  REDIS_URL?: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  OPENAI_API_KEY?: string
  YIR_API_KEY?: string
  NANOAPI_API_KEY?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  PAYMENT_NOTIFY_WEBHOOK_URL?: string
  RESEND_API_KEY?: string
  // Media Transformations 绑定（wrangler.backend.jsonc 的 "media"）：只有 OUTPUT_MODERATION=frames 时需要，模板默认不声明
  MEDIA_TRANSFORM?: MediaBinding
}
