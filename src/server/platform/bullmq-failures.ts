import { createHash } from 'node:crypto'
import type { Queue } from 'bullmq'
import { parseVideoJobMessage } from './queue'

/** 身份来自源队列与运输ID，避免同generation的不同失败消息互相覆盖。 */
export function videoDeadLetterId(source: Queue, jobId: string): string {
  return `dlq-${createHash('sha256').update(JSON.stringify([source.opts.prefix, source.name, jobId])).digest('hex')}`
}

/** 单消息持久责任移交；扫描、退款和进程恢复由后继宿主负责。 */
export async function transferFailedVideoJob(source: Queue, target: Queue, jobId: string): Promise<void> {
  if (source.qualifiedName === target.qualifiedName) throw new Error('Invalid dead letter queue')
  const job = await source.getJob(jobId)
  if (!job) return
  if (await job.getState() !== 'failed') {
    // 并发移交可能已经删源；存续的非failed消息不获得移交资格。
    if (!await source.getJob(jobId)) return
    throw new Error('Source video job is not failed')
  }
  const message = parseVideoJobMessage(job.data)
  const id = videoDeadLetterId(source, jobId)
  await target.add(message.kind, message, {
    jobId: id, attempts: 4, backoff: { type: 'video', delay: 10_000 },
    removeOnComplete: false, removeOnFail: false,
  })
  // 重复ID可能命中旧目标；验证真实持久对象，不能把add返回当内容一致证明。
  const stored = await target.getJob(id)
  if (!stored) throw new Error('Missing durable dead letter job')
  const actual = parseVideoJobMessage(stored.data)
  const backoff = stored.opts.backoff
  const state = await stored.getState()
  if (actual.kind !== message.kind || actual.generationId !== message.generationId
    || stored.opts.attempts !== 4 || stored.opts.removeOnComplete !== false || stored.opts.removeOnFail !== false
    || typeof backoff !== 'object' || backoff.type !== 'video' || backoff.delay !== 10_000
    || Object.keys(backoff).length !== 2
    || !['waiting', 'active', 'delayed', 'prioritized', 'completed', 'failed'].includes(state)) {
    throw new Error('Conflicting durable dead letter job')
  }
  // 未知Redis/锁错误原样抛出，源留待重试；目标完成/失败记录均保留以跨窗口去重。
  await job.remove({ removeChildren: false })
}
