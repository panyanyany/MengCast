import { spawn } from 'node:child_process'

export const WORKERS_BROWSER_CHILD = 'E2E_WORKERS_BROWSER_CHILD'

/** SDK的同步exit钩子只存在隔离子组；父信号通过IPC请求真正的异步清理。 */
export async function runIsolatedWorkersProcess(entry: string) {
  const child = spawn(process.execPath, [...process.execArgv, entry], { detached: true,
    env: { ...process.env, [WORKERS_BROWSER_CHILD]: '1' }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  let ready = false, completed = false, stopping = false, failure: unknown, timer: ReturnType<typeof setTimeout> | undefined
  /** 只向本次spawn的PID组发信号，超时或协议故障均明确失败，不能冒称清理成功。 */
  function forceStop(error: unknown) {
    failure = error
    if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL')
  }
  function sendStop() {
    if (!child.connected) return forceStop(new Error('Workers browser IPC disconnected before shutdown'))
    child.send({ kind: 'paired-browser-stop' }, error => { if (error) forceStop(error) })
  }
  function stop() {
    if (stopping) return
    stopping = true
    timer = setTimeout(() => forceStop(new Error('Workers browser child cleanup timed out')), 90_000)
    if (ready) sendStop()
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop)
  child.on('message', message => {
    if (message && typeof message === 'object' && 'kind' in message && message.kind === 'paired-browser-close-complete') completed = true
    if (message && typeof message === 'object' && 'kind' in message && message.kind === 'paired-browser-control-ready') {
      ready = true
      if (stopping) sendStop()
    }
  })
  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    // 只有子进程已完成close及实际观测并正常退出，父进程才可成功。
    if (failure) throw failure
    if (result.signal || result.code !== 0) throw new Error(`Workers browser child exited: ${result.signal ?? result.code}`)
    if (!completed) throw new Error('Workers browser child exited without completed cleanup')
  } finally {
    if (timer) clearTimeout(timer)
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, stop)
  }
}
