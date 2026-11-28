/** 内部队列消息不属于浏览器公开协议。 */
export type VideoJobMessage = { kind: 'submit' | 'poll'; generationId: string }
export interface VideoJobHandlers {
  submit(generationId: string): Promise<void>
  poll(generationId: string): Promise<void>
}

/** 分发只处理业务消息；ack、retry和运行时句柄属于平台适配器。 */
export async function dispatchVideoJob(payload: unknown, handlers: VideoJobHandlers): Promise<void> {
  const message = parseVideoJobMessage(payload)
  if (message.kind === 'submit') await handlers.submit(message.generationId)
  else await handlers.poll(message.generationId)
}

/** 未知消息在触及数据库或服务商前拒绝，禁止非法kind落入poll分支。 */
export function parseVideoJobMessage(payload: unknown): VideoJobMessage {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
    || Reflect.ownKeys(payload).length !== 2
    || !Object.hasOwn(payload, 'kind') || !Object.hasOwn(payload, 'generationId')
    || !('kind' in payload) || !('generationId' in payload)
    || (payload.kind !== 'submit' && payload.kind !== 'poll')
    || typeof payload.generationId !== 'string' || payload.generationId.trim().length === 0) {
    throw new Error('Invalid video job message')
  }
  return { kind: payload.kind, generationId: payload.generationId }
}
