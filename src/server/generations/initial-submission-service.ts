import { PlanConflict, type GenerationSubmissionRow, type InitialSubmissionPlan, type InitialSubmissionStore,
  type InitialSubmissionStartStore, type InitialSubmissionReceiptStore, type InitialSubmissionUnknownStore } from './submission-store'
import type { InitialSubmissionApplicationStore } from './submission-application-store'

export interface InitialSubmissionDependencies {
  store: InitialSubmissionStore
  start: InitialSubmissionStartStore
  receipt: InitialSubmissionReceiptStore
  unknown: InitialSubmissionUnknownStore
  application: InitialSubmissionApplicationStore
  prepareCurrent(generationId: string): Promise<InitialSubmissionPlan | null>
  execute(row: GenerationSubmissionRow): Promise<{ requestId: string; resultMeta: string }>
  enqueuePoll(generationId: string): Promise<void>
  now(): string
  newToken(): string
}

/** 旧持久事实先行；唯一start赢家锁外执行，未知结果不回queued或再次POST。 */
export async function runInitialSubmission(deps: InitialSubmissionDependencies, generationId: string,
  expected?: { provider: 'fal' | 'nanoapi' | 'yir'; stage: 'single' | 'scene' }) {
  let row = await deps.store.readInitial(generationId)
  if (!row) {
    const plan = await deps.prepareCurrent(generationId)
    if (!plan) return 'ineligible' as const
    try {
      const prepared = await deps.store.prepare(plan)
      if (prepared.kind === 'ineligible') return 'ineligible' as const
      row = prepared.row
    } catch (error) {
      if (!(error instanceof PlanConflict)) throw error
      row = await deps.store.readInitial(generationId)
      if (!row) throw error
    }
  }
  if (row.retired_at !== null) return 'ineligible' as const
  // 具体入口在start/apply前拒绝其他provider或阶段，不能先把scene变inflight。
  if (expected && (row.provider !== expected.provider || row.stage !== expected.stage)) return 'ineligible' as const
  if (row.stage !== 'single' && row.stage !== 'scene') throw new Error('Invalid initial submission stage')
  const stage = row.stage
  if (row.phase === 'inflight' || row.phase === 'unknown') return 'pending' as const
  if (row.phase === 'prepared') {
    const command = { generation_id: generationId, stage, plan_id: row.plan_id, claim_token: deps.newToken(), now: deps.now() }
    const started = await deps.start.startPrepared(command)
    if (started.kind !== 'started') return 'ineligible' as const
    row = started.row
    let result: { requestId: string; resultMeta: string }
    try { result = await deps.execute(row) }
    catch (error) {
      try { await deps.unknown.markUnknown({ ...command, now: deps.now() }) }
      catch (unknownError) { console.error('Initial submission unknown state persistence failed', unknownError) }
      throw error
    }
    // 远端接受后的本地失败保持inflight或真实已提交accepted；绝不回queued或重发HTTP。
    const recorded = await deps.receipt.recordReceipt({ generationId, stage, planId: row.plan_id,
      claimToken: command.claim_token, requestId: result.requestId, resultMeta: result.resultMeta, now: deps.now() })
    if (recorded.kind === 'not_matched') return 'ineligible' as const
  }
  // accepted重投不调用prepareCurrent或execute；只恢复live应用和轮询投递。
  const applied = await deps.application.applyAccepted({ generationId, stage, planId: row.plan_id,
    claimToken: row.claim_token!, now: deps.now() })
  if (applied.kind === 'not_matched') return 'ineligible' as const
  await deps.enqueuePoll(generationId)
  return 'polled' as const
}
