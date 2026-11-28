import { consentText } from '../consent'
import type { HttpAppContext } from '../http-context'
import { resolveHttpDependencies, type HttpDependencies } from '../http-dependencies'
import { Hono } from 'hono'
import { defaultStyle, findDuration, findStyle, isLocale } from '#/config/site'
import type { GenerationCreateInput } from '../generation-create'

import { publicGeneration, readJson, requireUser } from '../http'

import { assertOpen, utcDayStart, type RuntimeSettings } from '../settings'

import type { GenerationRow } from '../domain/rows'
import { ApiError, nowIso } from '../util'

import { type UploadDependencies } from '../uploads'
import { createUpload } from '../uploads'
import type { GenerationCreatePreflightStore } from '../generations/create-preflight-store'

/** 独立上传入口只接完整能力，不隐含尚未迁移的生成路由。 */
export function createUploadRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<UploadDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/api/uploads', async c => {
    const user = requireUser(c)
    const upload = await createUpload(resolveHttpDependencies(provided, c), c.req.raw, user.id)
    return c.json({ upload }, 201)
  })
  return routes
}

const MAX_ACTIVE_JOBS_PER_USER = 3

/** 具体能力逐请求读当前设置；原子资格及扣费由共用创建服务负责。 */
export interface GenerationRequestDependencies {
  preflight: GenerationCreatePreflightStore
  loadSettings(): Promise<RuntimeSettings>
  limit(userId: string): Promise<void>
  providerId(): string
  create(input: GenerationCreateInput): Promise<GenerationRow>
}

/** 默认Workers延迟装配，独立原生工厂不读取平台绑定。 */

/** 原生生成入口与上传工厂独立，不隐式挂载未迁移的平台路由。 */
export function createGenerationRequestRoutes<E extends HttpAppContext = HttpAppContext>(provided: HttpDependencies<GenerationRequestDependencies, E>) {
  const routes = new Hono<E>()
  routes.post('/api/generations', async (c) => {
    const user = requireUser(c)
    const deps = resolveHttpDependencies(provided, c)
    const settings = await deps.loadSettings()
    assertOpen(settings, user)
    await deps.limit(user.id)
    const body = await readJson<{ uploadId: string; durationId: string; styleId?: string; mockOutcome: string; locale: string; consent: unknown }>(c)
    // 授权由服务端核验，原文与扣费在同一创建事务内落库。
    if (body.consent !== true) throw new ApiError(400, 'consent_required')
    const duration = findDuration(body.durationId ?? '')
    if (!duration) throw new ApiError(400, 'invalid_duration')
    // 不带 styleId 用默认风格；带了但不存在报错，不悄悄换风格
    const style = body.styleId === undefined || body.styleId === null ? defaultStyle : findStyle(String(body.styleId))
    if (!style) throw new ApiError(400, 'invalid_style')
    // 预检保留尽早拒绝顺序；完整资格和额度仍由原生创建事务再次核对。
    const upload = await deps.preflight.findOwnedUpload(body.uploadId ?? '', user.id)
    if (!upload) throw new ApiError(400, 'invalid_upload')
    if (await deps.preflight.countActive(user.id) >= MAX_ACTIVE_JOBS_PER_USER) throw new ApiError(429, 'too_many_active_jobs')
    const cap = settings.generationDailyCap
    if (cap > 0 && (await deps.preflight.countSince(utcDayStart(nowIso()))) >= cap) throw new ApiError(429, 'daily_limit')
    if (isLocale(body.locale) && body.locale !== user.locale) await deps.preflight.rememberLocale(user.id, body.locale)

    const providerId = deps.providerId()
    const mockOutcome = providerId === 'mock' && (body.mockOutcome === 'fail' || body.mockOutcome === 'hang' || body.mockOutcome === 'output_reject') ? body.mockOutcome : null
    const meta = mockOutcome ? JSON.stringify({ mockOutcome }) : null
    const row = await deps.create({
      userId: user.id, templateId: style.id, durationId: duration.id, durationSeconds: duration.seconds,
      creditsCost: duration.credits, uploadId: upload.id, provider: providerId, providerMeta: meta, dailyCap: cap, consentText: await consentText(body.locale),
    })
    return c.json({ generation: publicGeneration(row) }, 201)
  })

  return routes
}

/** 默认Workers保留上传及生成的原路径。 */

