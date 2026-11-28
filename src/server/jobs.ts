import { createWorkersOutputProcessing } from './platform/workers-output-processing'
import { prepareCompletion } from './generations/prepare-completion'
import { generationUrls } from './media-signatures'
import { createWorkersReconcileDependencies } from './platform/workers-reconcile'
import { recoverStaleJobs } from './job-recovery'
import { createCloudflareOutputWriter } from './platform/cloudflare-storage'
import { downloadOutput, MAX_OUTPUT_BYTES, MAX_BUFFERED_OUTPUT_BYTES } from './generations/output-download'
import { createWorkersVideoJobHandlers } from './generations/workers-video-jobs'
import { createD1JobRecoveryStore } from './platform/database/d1-job-recovery-store'
import { dispatchVideoJob } from './platform/queue'
import { findDuration, findStyle } from '#/config/site'
import { jobToken, signedUploadUrl, templateSourceUrl } from './media'
import { expireStatements } from './credits'
import { failGeneration } from './platform/workers-generation'
import { notifyGenerationFinished } from './platform/workers-notifications'
import { reconcilePendingOrders } from './reconcile'
import type { GenerationRow, UploadRow, VideoJobMessage } from './types'
import { grantDueSubscriptions } from './platform/workers-subscriptions'
import { nowIso } from './util'
import { getVideoProvider } from './video'
import { VideoProviderError, type VideoSubmitResult } from './video/types'
import { createD1GenerationCompletionStore } from './platform/database/generation-completion-store'

export { failGeneration } from './platform/workers-generation'

const JOB_TIMEOUT_MINUTES = 45
export { MAX_OUTPUT_BYTES, MAX_BUFFERED_OUTPUT_BYTES } from './generations/output-download'

/** 默认Workers保留R2原流和Uint8Array路径，普通流桥不吞已知长度。 */
export function storeOutputFromUrl(
  env: Env, url: string, key: string,
  limits = { streamed: MAX_OUTPUT_BYTES, buffered: MAX_BUFFERED_OUTPUT_BYTES },
) {
  return downloadOutput(createCloudflareOutputWriter(env.MEDIA), url, key, limits)
}
const POLL_DELAY_SECONDS: Record<string, number> = { mock: 2, fal: 20, yir: 20, nanoapi: 30 }

export async function enqueueJob(env: Env, message: VideoJobMessage, delaySeconds = 0) {
  await env.VIDEO_QUEUE.send(message, delaySeconds > 0 ? { delaySeconds } : undefined)
}

/** 付费submit死信只恢复持久事实；mock和poll沿原退款终局。 */
export async function handleDeadLetter(env: Env, message: VideoJobMessage) {
  if (message.kind === 'submit') {
    const recovery = await workersHandlers(env).restoreSubmission(message.generationId)
    // 只有mock适用普通提交失败退款；付费不确定结果继续等待核对。
    if (recovery !== 'not-applicable') return false
  }
  return failGeneration(env, message.generationId, 'dead_letter', `Queue message (${message.kind}) exhausted its retries`)
}

/** 默认入口与PG共享严格provider/stage分派，mock仍由本地能力执行。 */
export function handleVideoJob(env: Env, message: unknown) {
  return dispatchVideoJob(message, workersHandlers(env))
}

/** mock只注入真实旧能力；所有付费任务均由独立持久服务接管。 */
function workersHandlers(env: Env) {
  return createWorkersVideoJobHandlers(env, {
    submit: id => processGeneration(env, id, submitGeneration),
    poll: id => processGeneration(env, id, pollGeneration),
  })
}

/** 逻辑清理后停止消费；退款继续由原生失败和清理流程负责。 */
async function processGeneration(env: Env, generationId: string,
  handle: (env: Env, generation: GenerationRow) => Promise<void>) {
  const generation = await env.DB.prepare('SELECT * FROM generations WHERE id = ?')
    .bind(generationId).first<GenerationRow>()
  if (!generation || generation.removed_at !== null || generation.expired_at !== null) return
  await handle(env, generation)
}

async function submitGeneration(env: Env, generation: GenerationRow) {
  // 此处只允许mock；误接付费能力必须在任何状态修改前暴露。
  if (generation.provider !== 'mock') throw new Error('Mock submission requires mock provider')
  if (generation.status !== 'queued') return
  // 先抢占并复核清理标记，旧queued快照不能在逻辑清理后启动付费提交。
  const claimed = await env.DB.prepare(
    `UPDATE generations SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'
     AND removed_at IS NULL AND expired_at IS NULL`,
  )
    .bind(nowIso(), generation.id)
    .run()
  if (!claimed.meta.changes) return

  const duration = findDuration(generation.duration_id)
  const style = findStyle(generation.template_id)
  const sourceFile = duration ? style?.sources[duration.id] : undefined
  const upload = await env.DB.prepare('SELECT * FROM uploads WHERE id = ?').bind(generation.upload_id).first<UploadRow>()
  if (!duration || !style || !sourceFile || !upload || upload.expired_at) {
    await failGeneration(env, generation.id, 'invalid_input', 'Upload, style or duration no longer exists')
    return
  }

  const provider = getVideoProvider(env, generation.provider)
  const baseMeta = parseMeta(generation.provider_meta)

  // 只在服务商尚未返回成功结果时恢复queued；接受后的本地故障不能触发再次付费提交。
  let result: VideoSubmitResult
  try {
    const webhookUrl = new URL(generationUrls(env).api(`/api/webhooks/${provider.id}`))
    webhookUrl.searchParams.set('gen', generation.id)
    webhookUrl.searchParams.set('token', await jobToken(env, generation.id))
    // 重新提交时请求体要和第一次一致，签名按任务创建时间算（任务 45 分钟超时，2 小时有效期足够）
    result = await provider.submit({
      generationId: generation.id,
      style,
      durationSeconds: generation.duration_seconds,
      imageUrl: await signedUploadUrl(env, upload.id, Date.parse(generation.created_at)),
      sourceVideoUrl: templateSourceUrl(env, sourceFile),
      sourceVideoKey: `templates/${sourceFile}`,
      webhookUrl: webhookUrl.toString(),
      meta: baseMeta,
    })
  } catch (error) {
    if (error instanceof VideoProviderError && !error.retryable) {
      await failGeneration(env, generation.id, error.code, error.message)
      return
    }
    // 可重试：放回 queued，让队列重投时重新抢占
    await env.DB.prepare(`UPDATE generations SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'processing'`)
      .bind(nowIso(), generation.id)
      .run()
    throw error
  }

  // 已接受的任务即使保存或入队失败也保持processing，原异常交给恢复流程定位。
  const now = nowIso()
  await env.DB.prepare(
    `UPDATE generations SET provider_request_id = ?, provider_meta = ?, started_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(result.requestId, JSON.stringify(result.meta), now, now, generation.id)
    .run()
  await enqueueJob(env, { kind: 'poll', generationId: generation.id }, POLL_DELAY_SECONDS[provider.id])
}

async function pollGeneration(env: Env, generation: GenerationRow) {
  if (generation.provider !== 'mock') throw new Error('Mock poll requires mock provider')
  if (generation.status !== 'processing' || !generation.provider_request_id) return
  const provider = getVideoProvider(env, generation.provider)
  let status
  try {
    status = await provider.status(generation.provider_request_id, parseMeta(generation.provider_meta))
  } catch (error) {
    if (error instanceof VideoProviderError && !error.retryable) {
      await failGeneration(env, generation.id, error.code, error.message)
      return
    }
    throw error
  }

  if (status.state === 'pending') {
    if (minutesSince(generation.created_at) > JOB_TIMEOUT_MINUTES) {
      await failGeneration(env, generation.id, 'timeout', 'Generation timed out')
      return
    }
    if (status.next) {
      // webhook 和定时轮询可能同时推进到下一步：服务商端靠幂等键只建一个任务，这里按旧任务 id 抢占，只写一次
      const advanced = await env.DB.prepare(
        `UPDATE generations SET provider_request_id = ?, provider_meta = ?, updated_at = ?
         WHERE id = ? AND status = 'processing' AND provider_request_id = ?`,
      )
        .bind(status.next.requestId, JSON.stringify(status.next.meta), nowIso(), generation.id, generation.provider_request_id)
        .run()
      if (!advanced.meta.changes) return
    } else {
      await env.DB.prepare('UPDATE generations SET updated_at = ? WHERE id = ?').bind(nowIso(), generation.id).run()
    }
    await enqueueJob(env, { kind: 'poll', generationId: generation.id }, POLL_DELAY_SECONDS[provider.id])
    return
  }

  if (status.state === 'failed') {
    await failGeneration(env, generation.id, status.code, status.message)
    return
  }

  const outputKey = `outputs/${generation.user_id}/${generation.id}.mp4`
  if ('url' in status.output) {
    if (!(await storeOutputFromUrl(env, status.output.url, outputKey))) {
      await failGeneration(env, generation.id, 'output_too_large', 'Provider output exceeds the size limit')
      return
    }
  } else {
    const source = await env.MEDIA.get(status.output.r2Key)
    if (!source) {
      await failGeneration(env, generation.id, 'output_missing', `R2 object ${status.output.r2Key} not found`)
      return
    }
    await env.MEDIA.put(outputKey, await source.arrayBuffer(), { httpMetadata: { contentType: 'video/mp4' } })
  }
  const now = nowIso()
  const costCents = status.costCents ?? provider.costCents(generation.duration_seconds, generation.template_id)
  const completion = createD1GenerationCompletionStore(env.DB)
  const command = { generationId: generation.id, userId: generation.user_id, outputKey, costCents, now }
  const failure = await prepareCompletion(completion, createWorkersOutputProcessing(env), generation, command)
  if (failure) {
    await failGeneration(env, generation.id, failure.code, failure.message)
    return
  }

  if (await completion.complete(command)) {
    await notifyGenerationFinished(env, generation.id)
    return
  }
  // 另一路只有当前仍合法成功且同key时才拥有这个对象，不能仅凭旧succeeded保留。
  if (await completion.hasValidOutput(command)) return
  // 资格已失效，沿原规则补删；服务商已出片，成本只在尚未记录时补记。
  // 先记成本，避免对象删除失败后终态轮询不再进入而永久漏记服务商费用。
  await completion.recordCostIfMissing(command)
  await env.MEDIA.delete(outputKey)
}

// 每 5 分钟：补投丢失的队列消息、超时任务失败退款、作废到期积分、年付订阅按月补发、pending 订单向支付商查单、清理过期会话和长期未支付订单、按保留期删除媒体
export async function runScheduledMaintenance(env: Env) {
  const db = env.DB
  await recoverStaleJobs({
    store: createD1JobRecoveryStore(db),
    enqueue: message => enqueueJob(env, message),
    fail: (id, code, message) => failGeneration(env, id, code, message),
    reportUnknown: (generationId, provider) => console.error('provider submission outcome unknown', { generationId, provider }),
  }, Date.now())

  const now = nowIso()
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    db
      .prepare(`UPDATE orders SET status = 'canceled', updated_at = ? WHERE status = 'pending' AND created_at < ?`)
      .bind(now, new Date(Date.now() - 24 * 3600_000).toISOString()),
    ...expireStatements(db, now),
  ])

  // 年付订阅按月补发积分
  const grants = await grantDueSubscriptions(env)
  if (grants.checked) console.log('subscription grants', grants)

  // 24 小时内的 pending 订单向支付商查单，补救丢失的 webhook（超过 24 小时的已在上面取消，两者不重叠）
  const reconciled = await reconcilePendingOrders(createWorkersReconcileDependencies(env))
  if (reconciled.checked) console.log('order reconcile sweep', reconciled)
}

function parseMeta(value: string | null): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function minutesSince(iso: string) {
  return (Date.now() - Date.parse(iso)) / 60_000
}
