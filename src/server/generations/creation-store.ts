import type { GenerationRow } from '../domain/rows'

/** 入口完成风格、时长与服务商选择后，固定任务身份、价格和同一命令时间。 */
export interface GenerationCreateCommand {
  id: string
  userId: string
  templateId: string
  durationId: string
  durationSeconds: number
  creditsCost: number
  uploadId: string
  provider: string
  providerMeta: string | null
  now: string
  consentText?: string // HTTP入口提供服务端取出的授权原文；旧内部调用保留空值。
  dailyCap: number
}
export interface GenerationCreateStore {
  create(command: GenerationCreateCommand): Promise<GenerationRow>
}
