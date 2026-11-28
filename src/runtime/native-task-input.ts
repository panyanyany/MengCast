import { parseNativeHostInput } from './native-host-input'
import { NativeConfigurationError, type NativeConfigurationInput } from './native-config-values'

type NativeTaskInput = ReturnType<typeof parseNativeHostInput> & {
  task: { maintenanceIntervalMs: number; failureScanIntervalMs: number }
}

/** 任务周期只来自私有JSON；公共业务配置仍沿唯一host解析器。 */
export function parseNativeTaskInput(source: NativeConfigurationInput, text: string): NativeTaskInput {
  const invalid = (key: string): never => { throw new NativeConfigurationError(key, 'invalid private task input') }
  let value: unknown
  try { value = JSON.parse(text) } catch { return invalid('host') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('host')
  const host = { ...value } as Record<string, unknown>, task = host.task
  if (!task || typeof task !== 'object' || Array.isArray(task)) return invalid('task')
  const fields = task as Record<string, unknown>
  if (Object.keys(fields).some(key => !['maintenanceIntervalMs', 'failureScanIntervalMs'].includes(key))) return invalid('task')
  function interval(key: string) {
    const value = fields[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 86_400_000) return invalid(`task.${key}`)
    return value
  }
  const intervals = { maintenanceIntervalMs: interval('maintenanceIntervalMs'), failureScanIntervalMs: interval('failureScanIntervalMs') }
  delete host.task
  return { ...parseNativeHostInput(source, JSON.stringify(host)), task: intervals }
}
