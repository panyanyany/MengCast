import type { GenerationRow } from './domain/rows'

export interface AdminGenerationFilter { status?: string; q?: string; limit: number; offset: number }
export type AdminGenerationRow = GenerationRow & { user_email: string }
/** 后台跨用户排障保留原始任务字段；HTTP入口负责管理员资格和媒体权限。 */
export interface AdminGenerationQueryStore {
  list(filter: AdminGenerationFilter): Promise<{ generations: AdminGenerationRow[]; revenuePerCreditCents: number | null }>
  findOutputKey(generationId: string): Promise<string | null>
}
