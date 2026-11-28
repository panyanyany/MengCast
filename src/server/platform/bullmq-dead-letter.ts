import type { SubmissionRecovery } from '../generations/video-job-handlers'
import type Redis from 'ioredis'
import type { PoolClient } from 'pg'
import { enqueueGenerationFailureNotification, type NotificationDependencies } from '../notifications'
import { failGeneration } from '../generation-failure'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createBullMqWorker } from './bullmq-worker'

/** DLQ退款后最佳努力通知；只有已持久入箱的消息才由发件箱重试保护。 */
export function createBullMqDeadLetterWorker(client: Redis, options: {
  pool: { connect(): Promise<PoolClient> }
  notification: NotificationDependencies
  queueName: string
  prefix: string
  autorun?: boolean
  onError(error: Error): void
  restoreSubmission?(generationId: string): Promise<SubmissionRecovery>
}) {
  const store = createPostgresGenerationFailureStore(options.pool)
  const notifyFinished = (id: string) => enqueueGenerationFailureNotification(options.notification, id)
  return createBullMqWorker(client, { ...options, process: async message => {
    // 已付费的submit责任不能被运输重试耗尽误退；恢复仍必须通过同一持久准入。
    if (message.kind === 'submit' && options.restoreSubmission) {
      const recovery = await options.restoreSubmission(message.generationId)
      if (recovery !== 'not-applicable') return
    }
    const changed = await failGeneration({ store, notifyFinished }, message.generationId,
      'dead_letter', `Queue message (${message.kind}) exhausted its retries`)
    // 已退款不代表已入箱；原生退款历史校验通过后仍使用同一通知业务键补齐。
    if (!changed) await notifyFinished(message.generationId)
  } })
}
