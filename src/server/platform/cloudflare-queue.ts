import { parseVideoJobMessage, type VideoJobMessage } from './queue'

export interface CloudflareVideoHandlers {
  process(message: VideoJobMessage): Promise<void>
  deadLetter(message: VideoJobMessage): Promise<unknown>
}
/** 平台消息生命周期不进入业务handler。 */
export async function consumeCloudflareVideoBatch(
  batch: Pick<MessageBatch<unknown>, 'messages' | 'queue'>, handlers: CloudflareVideoHandlers,
) {
  const deadLetter = batch.queue.endsWith('-dlq')
  for (const message of batch.messages) {
    try {
      const body = parseVideoJobMessage(message.body)
      if (deadLetter) {
        console.error('video job dead-lettered', body)
        await handlers.deadLetter(body)
      } else await handlers.process(body)
      message.ack()
    } catch (error) {
      // 保留原Error与stack；单项失败不能阻断后续消息。
      console.error(deadLetter ? 'dead letter handling failed' : 'video job failed, will retry', message.body, error)
      if (deadLetter) message.retry()
      else message.retry({ delaySeconds: Math.min(300, 10 * 2 ** message.attempts) })
    }
  }
}
