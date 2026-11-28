export type GenerationSubmissionStage = 'single' | 'scene' | 'video'
export type GenerationSubmissionPhase = 'prepared' | 'inflight' | 'accepted' | 'unknown'
export type GenerationSubmissionProvider = 'fal' | 'yir' | 'nanoapi' | 'mock'

/** 仅持久行合同；远端收据accepted不代表仍可应用到live任务。 */
export interface GenerationSubmissionRow {
  generation_id: string
  stage: GenerationSubmissionStage
  plan_id: string
  user_id: string
  provider: GenerationSubmissionProvider
  schema_version: number
  endpoint: string | null
  raw_body: string | null
  auth_identity: string
  idempotency_key: string | null
  continuation_body: string | null
  /** 仅video的冻结scene成本；NULL是历史未知，不代表0或付费执行资格。 */
  scene_cost_cents: number | null
  phase: GenerationSubmissionPhase
  claim_token: string | null
  request_id: string | null
  result_meta: string | null
  accepted_at: string | null
  retired_at: string | null
  created_at: string
  updated_at: string
}

/** 双库原生store后继分别报告事实持久化和live写回，迟到不能复活任务。 */
export interface GenerationSubmissionAcceptance {
  receiptRecorded: boolean
  generationUpdated: boolean
}
export type InitialSubmissionStage = Exclude<GenerationSubmissionStage, 'video'>
export type InitialSubmissionPlan = Pick<GenerationSubmissionRow,
  'generation_id' | 'plan_id' | 'user_id' | 'provider' | 'schema_version' | 'endpoint' | 'raw_body'
  | 'auth_identity' | 'idempotency_key' | 'continuation_body'> & { stage: InitialSubmissionStage; now: string }
export interface InitialSubmissionClaim {
  generation_id: string; stage: InitialSubmissionStage; plan_id: string; claim_token: string; now: string
}
export interface InitialSubmissionStore {
  /** 只读冻结历史及退休墓碑；不授予HTTP资格。 */
  readInitial(generationId: string): Promise<GenerationSubmissionRow | null>
  prepare(plan: InitialSubmissionPlan): Promise<{ kind: 'prepared' | 'existing'; row: GenerationSubmissionRow } | { kind: 'ineligible' }>
  claim(command: InitialSubmissionClaim): Promise<{ kind: 'claimed'; row: GenerationSubmissionRow } | { kind: 'ineligible' }>
}
export const initialSubmissionFields = ['generation_id', 'stage', 'plan_id', 'user_id', 'provider',
  'schema_version', 'endpoint', 'raw_body', 'auth_identity', 'idempotency_key', 'continuation_body'] as const
export class PlanConflict extends Error {
  constructor() { super('Immutable generation submission plan conflicts'); this.name = 'PlanConflict' }
}
/** NULL、空串及请求字节逐字段比较，禁止规范化JSON或以新输入覆盖旧请求。 */
export function assertSameInitialPlan(row: GenerationSubmissionRow, plan: InitialSubmissionPlan) {
  if (initialSubmissionFields.some(field => row[field] !== plan[field])) throw new PlanConflict()
}
export interface InitialSubmissionReceipt {
  generationId: string; stage: InitialSubmissionStage; planId: string; claimToken: string
  requestId: string; resultMeta: string; now: string
}
export interface InitialSubmissionReceiptStore {
  recordReceipt(command: InitialSubmissionReceipt): Promise<{ kind: 'recorded' | 'existing' | 'not_matched' }>
}
export class ReceiptConflict extends Error {
  constructor() { super('Generation submission receipt conflicts'); this.name = 'ReceiptConflict' }
}
export interface InitialSubmissionUnknownStore {
  markUnknown(command: InitialSubmissionClaim): Promise<{ kind: 'marked' | 'existing' | 'not_matched' }>
}

/** 唯一原子启动授权；inflight历史或同token重放不授第二次HTTP资格。 */
export interface InitialSubmissionStartStore {
  startPrepared(command: InitialSubmissionClaim): Promise<{ kind: 'started'; row: GenerationSubmissionRow } | { kind: 'ineligible' }>
}

/** 第二阶段只标结果不确定事实，不借用initial执行或NULL live资格。 */
export type VideoSubmissionClaim = Omit<InitialSubmissionClaim, 'stage'> & { stage: 'video' }
export interface VideoSubmissionUnknownStore {
  markUnknown(command: VideoSubmissionClaim): ReturnType<InitialSubmissionUnknownStore['markUnknown']>
}

/** 视频收据仅记录原token的远端事实，accepted不代表live已完成scene→video切换。 */
export type VideoSubmissionReceipt = Omit<InitialSubmissionReceipt, 'stage'> & { stage: 'video' }
export interface VideoSubmissionReceiptStore {
  recordReceipt(command: VideoSubmissionReceipt): ReturnType<InitialSubmissionReceiptStore['recordReceipt']>
}
