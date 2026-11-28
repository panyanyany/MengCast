import Redis from 'ioredis'
import { once } from 'node:events'

// 仅使用父进程提供的两源SHA白名单模块，连接秘密不进入argv或stdout。
const { createBullMqWorker }: typeof import("../../../src/server/platform/bullmq-worker.ts") = await import(process.env.WORKER_MODULE!)
const client = new Redis(process.env.TEST_REDIS_URL!, { maxRetriesPerRequest: null })
const send = (type: string, values = {}) => process.send?.({ type, ...values })
const onError = () => send('error')
client.on('error', onError)
let worker: ReturnType<typeof createBullMqWorker> | undefined
process.on('message', async command => {
  try {
    if (command === 'start') {
      worker = createBullMqWorker(client, {
        queueName: 'video', prefix: process.env.QUEUE_PREFIX!, onError,
        async process(message) {
          await client.rpush(`${process.env.QUEUE_PREFIX}:pids`, String(process.pid))
          send('active', { pid: process.pid, message })
          // 首进程真实持锁执行业务，父进程SIGKILL；不用throw模拟退出。
          if (process.env.WORKER_MODE === 'hold') await new Promise(() => {})
        },
      })
      worker.on('stalled', id => send('stalled', { id }))
      worker.on('completed', job => send('completed', { id: job.id }))
      await worker.waitUntilReady()
      send('started', { lockDuration: worker.opts.lockDuration,
        stalledInterval: worker.opts.stalledInterval, maxStalledCount: worker.opts.maxStalledCount })
    }
    if (command === 'stop') {
      await worker?.close()
      const ended = client.status === 'end' ? Promise.resolve() : once(client, 'end')
      try { if (client.status === 'ready') await client.quit() } finally { client.disconnect(); await ended }
      send('closed')
      process.disconnect!()
    }
  } catch { onError() }
})
await client.ping()
send('ready')
