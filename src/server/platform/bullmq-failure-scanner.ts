import type { Queue } from 'bullmq'
import { transferFailedVideoJob } from './bullmq-failures'

/** 每轮只扫描一页；保留的坏消息占offset，已删消息不占，尾部重新循环。 */
export function createVideoFailureScanner(source: Queue, target: Queue, options: {
  intervalMs: number
  onError(error: unknown, jobId?: string): void
}) {
  if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1) throw new Error('Invalid scanner interval')
  let offset = 0
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  /** 错误责任留在源或目标；逐条诊断让损坏消息不饿死后面的合法失败。 */
  async function page() {
    const jobs = await source.getJobs(['failed'], offset, offset + 89, true)
    let retained = 0
    for (const job of jobs) {
      if (!job.id) throw new Error('Missing failed job identity')
      try { await transferFailedVideoJob(source, target, job.id) } catch (error) {
        options.onError(error, job.id)
      }
      if (await source.getJob(job.id)) retained++
    }
    // 满页全部删除时仍从同一offset取下一页；短页完成后从头循环。
    offset = jobs.length < 90 ? 0 : offset + retained
  }
  /** 手工唤醒与定时共享同一个Promise，不创建重叠移交批次。 */
  function scan(): Promise<void> {
    if (closed) return Promise.reject(new Error('Video failure scanner closed'))
    if (active) return active
    if (timer) clearTimeout(timer)
    const task = page().finally(() => {
      active = undefined
      if (!closed) timer = setTimeout(() => { void scan().catch(error => options.onError(error)) }, options.intervalMs)
    })
    active = task
    return task
  }
  const ready = scan()
  // 启动失败保留ready原拒绝，同时保证未await的宿主也获得明确诊断。
  void ready.catch(error => options.onError(error))
  return {
    ready, scan,
    /** 停止新周期并等待本轮，不关闭宿主持有的Queue或Redis。 */
    async close() {
      closed = true
      if (timer) clearTimeout(timer)
      await active
    },
  }
}
