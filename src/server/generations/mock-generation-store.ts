/** 仅解除当前用户mock的hang；不授予轮询、对象写入或任务完成资格。 */
export interface MockGenerationStore {
  armOwned(userId: string, generationId: string): Promise<boolean>
}
