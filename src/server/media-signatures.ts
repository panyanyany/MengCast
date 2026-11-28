import { createPublicUrls } from '#/shared/urls'
import { isWeakSessionSecret } from './config-health'
import { ApiError, base64Url, constantTimeEqual, hmacSha256, isProduction } from './util'

/** 签名只依赖普通配置，原生宿主不需要平台句柄。 */
export interface MediaSigningConfiguration { SITE_URL: string; API_URL?: string; SESSION_SECRET?: string; APP_ENV?: string }

/** 后端媒体与回调使用API origin；旧同源配置沿用网站地址，不接请求Host。 */
export function generationUrls(config: MediaSigningConfiguration) {
  return createPublicUrls({ siteUrl: config.SITE_URL, apiUrl: config.API_URL?.trim() || config.SITE_URL })
}

// 生产环境的签名密钥缺失、过短或仍是示例值时拒绝签名，而不是签出可伪造的 URL
function signingSecret(env: MediaSigningConfiguration) {
  const secret = env.SESSION_SECRET ?? ''
  if (isProduction(env) && isWeakSessionSecret(secret)) {
    throw new ApiError(503, 'server_misconfigured', 'SESSION_SECRET is missing, shorter than 32 characters, or still the example value')
  }
  return secret
}

// 给视频 provider 拉取用户上传图片用的短期签名 URL：/media/uploads/<uploadId>?exp=&sig=
// issuedAtMs 固定时 URL 也固定：同一任务重新提交时请求体不变（yir 的幂等键按请求体识别）
export async function signedUploadUrl(env: MediaSigningConfiguration, uploadId: string, issuedAtMs = Date.now(), ttlSeconds = 2 * 3600) {
  const exp = Math.floor(issuedAtMs / 1000) + ttlSeconds
  const sig = base64Url(await hmacSha256(signingSecret(env), `upload:${uploadId}:${exp}`))
  return generationUrls(env).media(`/media/uploads/${uploadId}?exp=${exp}&sig=${sig}`)
}

export async function verifyUploadSignature(env: MediaSigningConfiguration, uploadId: string, exp: string | null, sig: string | null) {
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false
  const expected = base64Url(await hmacSha256(signingSecret(env), `upload:${uploadId}:${exp}`))
  return constantTimeEqual(expected, sig)
}

// fal webhook 回调地址里带的 token，防止伪造回调触发无意义的轮询
export async function jobToken(env: MediaSigningConfiguration, generationId: string) {
  return base64Url(await hmacSha256(signingSecret(env), `job:${generationId}`))
}

export function templateSourceUrl(env: MediaSigningConfiguration, file: string) {
  return generationUrls(env).media(`/media/templates/${file}`)
}

