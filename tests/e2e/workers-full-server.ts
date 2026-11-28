import { fileURLToPath } from 'node:url'
import { runIsolatedWorkersProcess, WORKERS_BROWSER_CHILD } from './workers-browser-process'

// 父进程只持有自有子组；Miniflare的同步SIGTERM退出不得截断真实fixture.close。
if (process.env[WORKERS_BROWSER_CHILD] === '1') {
  if (!process.send) throw new Error('Workers browser child requires IPC')
  const { openStaticWorkersFixture } = await import('./static-workers-fixture')
  const { runPairedBrowserServer } = await import('./paired-browser-server')
  await runPairedBrowserServer({ label: 'Workers', artifactDirectory: '.tmp/workers-full-browser',
    control: 'ipc', openFixture: openStaticWorkersFixture })
} else await runIsolatedWorkersProcess(fileURLToPath(import.meta.url))
