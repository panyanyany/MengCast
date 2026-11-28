import type { ConcurrentlyCommandInput, ConcurrentlyOptions } from 'concurrently'
import concurrently from 'concurrently'
import { fileURLToPath } from 'node:url'

/** 成熟管理器负责整棵进程树；准备步骤和常驻服务组复用同一退出约定。 */
export async function runDevelopmentProcesses(commands: ConcurrentlyCommandInput[], options: Partial<ConcurrentlyOptions> = {}): Promise<boolean> {
  let interrupted = false
  const onSignal = () => { interrupted = true }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal)
  try {
    const group = concurrently(commands, { cwd: fileURLToPath(new URL('..', import.meta.url)),
      killOthersOn: ['failure', 'success'], killSignal: 'SIGTERM', killTimeout: 120_000, prefix: 'name', ...options })
    await group.result
    return !interrupted
  } catch (error) {
    if (interrupted) return false
    // 库的CloseEvent包含完整命令环境，不能作为cause或日志输出。子进程原错误已由stdio保留。
    // eslint-disable-next-line preserve-caught-error -- CloseEvent附带私有环境，原始子进程错误已独立输出。
    if (Array.isArray(error)) throw new Error('Development process failed')
    throw error
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, onSignal)
  }
}
