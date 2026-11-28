interface NativeProcessHost {
  close(): Promise<void>
  draining?: Promise<void>
  fatal: Promise<{ error: unknown; cleanupError?: unknown }>
}

/** API和任务进程共用已验证的信号排空；具体资源及就绪日志仍由各宿主拥有。 */
export async function runNativeProcess(label: string, open: (signal: AbortSignal) => Promise<NativeProcessHost>, options: { startupTimeoutMs?: number; drainTimeoutMs?: number; terminate?: () => void } = {}) {
  const controller = new AbortController()
  const startupTimeout = options.startupTimeoutMs ?? 30_000, drainTimeout = options.drainTimeoutMs ?? 90_000
  if (![startupTimeout, drainTimeout].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid native lifecycle timeout')
  let watchdog: ReturnType<typeof setTimeout> | undefined
  // 错误示范：仅race返回会遗留后台写入。最后期限必须终止整个自有进程，交由持久认领恢复。
  const armDrain = () => {
    if (watchdog) return
    watchdog = setTimeout(() => {
      console.error(`${label} drain deadline exceeded; terminating process`)
      const terminate = options.terminate ?? (() => process.exit(1))
      terminate()
    }, drainTimeout)
  }
  let stop!: () => void
  const signal = new Promise<{ kind: 'signal' }>(resolve => { stop = () => { controller.abort(new Error('Native process stopping')); armDrain(); resolve({ kind: 'signal' }) } })
  // 启动期间也接管信号：等资源创建返回后再走相同关闭链。
  process.on('SIGTERM', stop); process.on('SIGINT', stop)
  let host: NativeProcessHost | undefined, failed = false, primary: unknown
  try {
    const startup = setTimeout(() => { controller.abort(new Error('Native startup timed out')); armDrain() }, startupTimeout)
    try { host = await open(controller.signal) } finally { clearTimeout(startup) }
    void host.draining?.then(armDrain)
    const outcome = await Promise.race([signal, host.fatal.then(result => ({ kind: 'fatal' as const, ...result }))])
    if (outcome.kind === 'fatal') {
      if (outcome.cleanupError) console.error(`${label} fatal cleanup failed`, outcome.cleanupError)
      throw outcome.error
    }
  } catch (error) { failed = true; primary = error }
  finally {
    armDrain()
    try { await host?.close() }
    catch (error) {
      // 次生关闭失败不能覆盖最初driver错误和堆栈。
      if (failed) console.error(`${label} close failed`, error)
      else { failed = true; primary = error }
    }
    // drain期间继续接住重复信号，关闭完成后才恢复进程原有处理。
    if (watchdog) clearTimeout(watchdog)
    process.off('SIGTERM', stop); process.off('SIGINT', stop)
  }
  if (failed) throw primary
}
