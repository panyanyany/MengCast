/** 可信轮询结果携带固定owner、对象key、成本和同一完成时间。 */
export interface GenerationCompletionCommand {
  generationId: string
  userId: string
  outputKey: string
  costCents: number
  now: string
  expectedRequestId?: string
}
/** 只管理完成写回、合法同key输出判定及未记成本，不处理媒体或通知。 */
export interface GenerationCompletionStore {
  complete(command: GenerationCompletionCommand): Promise<boolean>
  hasValidOutput(command: GenerationCompletionCommand): Promise<boolean>
  recordCostIfMissing(command: GenerationCompletionCommand): Promise<void>
}

/** 省略保持旧caller；显式条件必须是实际非空服务商请求号。 */
export function assertCompletionRequest(command: GenerationCompletionCommand): void {
  if (command.expectedRequestId !== undefined && (typeof command.expectedRequestId !== 'string' || !command.expectedRequestId.length)) {
    throw new Error('Invalid expected generation request')
  }
}
