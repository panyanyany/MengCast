import { mkdir, writeFile } from 'node:fs/promises'

interface PairedBrowserFixture {
  close(): Promise<void>
  mailAccepted(): number
  errors: unknown[]
  siteOrigin: string
  apiOrigin: string
  fatal?: Promise<{ error: unknown; cleanupError?: unknown }>
}

/** 双来源浏览器runner共用真实进程生命周期；业务资源仍由各自fixture持有。 */
export async function runPairedBrowserServer(input: {
  label: string; artifactDirectory: string; control?: 'ipc'
  openFixture(options: { full: { sitePort: number; apiPort: number }; signal: AbortSignal }): Promise<PairedBrowserFixture>
}) {
  if (input.control === 'ipc' && (!process.send || !process.disconnect)) throw new Error('Paired browser IPC control missing')
  const sitePort = Number(process.env.E2E_PORT ?? 3000)
  if (!Number.isSafeInteger(sitePort) || sitePort < 1024 || sitePort > 65534) throw new Error('Invalid paired browser port')
  const controller = new AbortController(), cancellation = new Error(`${input.label} browser startup cancelled`)
  let fixture: PairedBrowserFixture | undefined, closing: Promise<void> | undefined, stopping = false, failed = false, disconnecting = false
  /** 仅识别本次signal取消，不将配置、连接或清理故障转换成成功。 */
  const cancelled = (error: unknown) => error === cancellation ||
    (error instanceof Error && error.name === 'AbortError' && error.cause === cancellation)
  /** 启动取消等待fixture的catch清理；运行关闭等待全部资源排空并写实际观测。 */
  function close() {
    if (!fixture) controller.abort(cancellation)
    return closing ??= (async () => {
      let current = fixture
      if (!current) {
        try { current = await startup } catch (error) { if (!cancelled(error)) throw error }
      }
      let failure: unknown
      try { await current?.close() } catch (error) { failure = error }
      await mkdir(input.artifactDirectory, { recursive: true })
      await writeFile(`${input.artifactDirectory}/server-observation.json`, JSON.stringify({
        siteOrigin: `http://127.0.0.1:${sitePort}`, apiOrigin: `http://127.0.0.1:${sitePort + 1}`,
        mailAccepted: current?.mailAccepted() ?? 0, errorCount: current?.errors.length ?? 0,
        phase: current ? 'running-closed' : 'startup-cancelled', cleanup: failure ? 'failed' : 'passed',
      }, null, 2))
      if (failure) throw failure
    })().finally(async () => {
      if (input.control === 'ipc' && process.connected) {
        disconnecting = true
        try {
          await new Promise<void>((resolve, reject) => process.send!({ kind: 'paired-browser-close-complete' }, error => error ? reject(error) : resolve()))
        } finally { if (process.connected) process.disconnect!() }
      }
    })
  }
  /** 致命失败为粘性状态，后到SIGTERM不能把失败退出码改为0。 */
  function stop() {
    stopping = true
    void close().then(() => { process.exitCode = failed ? 1 : 0 }, error => {
      failed = true; console.error(error); process.exitCode = 1
    })
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop)
  if (input.control === 'ipc') {
    // 父进程异常退出仍实际清理；不能让detached SDK成为孤儿进程。
    process.on('disconnect', () => { if (!disconnecting) { failed = true; stop() } })
    process.on('message', message => {
      if (message && typeof message === 'object' && 'kind' in message && message.kind === 'paired-browser-stop') stop()
    })
    process.send!({ kind: 'paired-browser-control-ready' })
  }
  const startup = input.openFixture({ full: { sitePort, apiPort: sitePort + 1 }, signal: controller.signal })
  try {
    fixture = await startup
    if (stopping) await close()
    else {
      void fixture.fatal?.then(async result => {
        failed = true; console.error(`${input.label} browser host fatal`, result.error)
        try { await close() } catch (error) { console.error(error) }
        process.exitCode = 1
      })
      console.log(`${input.label} full browser ready: ${fixture.siteOrigin} -> ${fixture.apiOrigin}`)
    }
  } catch (error) {
    if (!stopping || !cancelled(error)) throw error
    await close()
  }
}
