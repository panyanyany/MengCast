import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { appendFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

type Operation = 'collect' | 'generate' | 'preview'
type Outcome = 'success' | 'partial' | 'no-results' | 'failed' | 'interrupted'

type SafeDetails = {
  phase?: string; code?: string; field?: string; provider?: string; stage?: string; result?: string
  operation?: string; stepId?: string; allowedIds?: readonly string[]; sizeSource?: 'declared' | 'read'
  attempt?: number; status?: number; elapsedMs?: number; checked?: number; retained?: number; index?: number; visualIndex?: number
  candidates?: number; accepted?: number; bytes?: number; limitBytes?: number
}

export type WorkbenchDiagnostic = Pick<SafeDetails, 'field' | 'checked' | 'retained'> & {
  runId: string; phase: string; code: string; outcome?: Outcome
}
type DiagnosticEvent = 'operation.started' | 'operation.finished' | 'operation.step' | 'provider.attempt'
type Run = { id: string; directory: string; draftId?: string; operation: Operation; started: number; finished?: boolean }
const context = new AsyncLocalStorage<Run>()
const queue = new Map<string, Promise<void>>()
const logLimit = 2 * 1024 * 1024
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const fixedToken = /^[a-z0-9][a-z0-9._-]{0,79}$/u
const fieldPath = /^(?:[A-Za-z][A-Za-z0-9]*(?:\[\d{1,3}\])?)(?:\.[A-Za-z][A-Za-z0-9]*(?:\[\d{1,3}\])?){0,7}$/u

/** 诊断仅接收约定的结构字段，严禁透传模型或供应商的自由文本。 */
function safeDetails(input: SafeDetails) {
  const result: Record<string, string | number | string[]> = {}
  for (const key of ['phase', 'code', 'stage', 'result', 'operation'] as const) {
    const value = input[key]
    if (typeof value === 'string' && fixedToken.test(value)) result[key] = value
  }
  if (input.provider && /^(?:rss|scrappa(?:-news|-web)?|brave|speech|fish|h3|kie|cache|vision-\d{1,2}|text-model(?:-fallback-\d{1,2})?)$/u.test(input.provider)) {
    result.provider = input.provider
  }
  if (input.field && input.field.length <= 120 && fieldPath.test(input.field)) result.field = input.field
  if (input.sizeSource === 'declared' || input.sizeSource === 'read') result.sizeSource = input.sizeSource
  if (Array.isArray(input.allowedIds)) {
    result.allowedIds = input.allowedIds.filter(id => typeof id === 'string' && /^(?:[sel]\d{1,4}|s[1-8]-v[1-4]|[0-9a-f]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u.test(id)).slice(0, 24)
  }
  for (const key of ['attempt', 'status', 'elapsedMs', 'checked', 'retained', 'index', 'visualIndex', 'candidates', 'accepted', 'bytes', 'limitBytes'] as const) {
    const value = input[key]
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value
  }
  return result
}

/** 同一期的追加与轮转排队，最多保留两个固定大小的本机文件。 */
function append(directory: string, row: object) {
  const path = join(directory, 'workbench.log')
  const line = JSON.stringify(row) + '\n'
  const next = (queue.get(path) ?? Promise.resolve()).then(async () => {
    const size = await stat(path).then(info => info.size, () => 0)
    if (size + Buffer.byteLength(line) > logLimit) await rename(path, path + '.1')
    await appendFile(path, line, { mode: 0o600 })
  }).catch(() => { console.error('无法写入工作台诊断日志。') })
  queue.set(path, next)
  return next.finally(() => { if (queue.get(path) === next) queue.delete(path) })
}

/** 运行沿异步边界传播，草稿互不干扰，后台重试仍使用原先绑定的编号。 */
export function createWorkbenchRun(directory: string, operation: Operation, draftId?: string, runId?: string): Run {
  return {
    id: runId && uuid.test(runId) ? runId : randomUUID(), directory, operation,
    draftId: draftId && uuid.test(draftId) ? draftId : undefined, started: performance.now(),
  }
}

export function inWorkbenchRun<T>(run: Run, action: () => T) {
  return context.run(run, action)
}

export function currentWorkbenchRun() {
  return context.getStore()
}

/** 写入事件编号及经过筛选的详情，发布摘要跟随当前工作台版本。 */
function event(run: Run, eventName: DiagnosticEvent, details: SafeDetails, outcome?: Outcome, elapsed = false) {
  const release = process.env.MENGCAST_WORKBENCH_RELEASE
  const { operation: action, ...safe } = safeDetails(details)
  const failed = details.result === 'failed' || outcome === 'failed' || outcome === 'interrupted'
  const warning = outcome === 'partial' || outcome === 'no-results' || details.result === 'partial' ||
    details.result === 'pending' || (eventName === 'provider.attempt' && details.result !== 'success' && details.result !== 'cache-hit')
  return append(run.directory, {
    schemaVersion: 1, time: new Date().toISOString(), event: eventName, severity: failed ? 'error' : warning ? 'warn' : 'info',
    version: release && /^[0-9a-f]{7,64}$/u.test(release) ? release : 'unknown', draftId: run.draftId ?? null, runId: run.id,
    stepId: details.stepId && uuid.test(details.stepId) ? details.stepId : randomUUID(),
    operation: run.operation, action, ...safe, outcome,
    ...(elapsed && { elapsedMs: Math.round(performance.now() - run.started) }),
  })
}

export function startWorkbenchRun(run: Run, phase: string) {
  return event(run, 'operation.started', { phase })
}

export function logWorkbenchStep(details: SafeDetails, provider = false) {
  const run = currentWorkbenchRun()
  return run ? event(run, provider ? 'provider.attempt' : 'operation.step', details) : Promise.resolve()
}

export function finishWorkbenchRun(run: Run, outcome: Outcome, details: SafeDetails) {
  if (run.finished) return Promise.resolve()
  run.finished = true
  return event(run, 'operation.finished', details, outcome, outcome !== 'interrupted')
}
