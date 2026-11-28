import Redis from 'ioredis'
import { Queue } from 'bullmq'
import { once } from 'node:events'

// 子进程仅执行父测试提供的已接受模块；凭据从环境继承，不写stdout或argv。
const { createVideoFailureScanner }: typeof import("../../../src/server/platform/bullmq-failure-scanner.ts") = await import(process.env.SCANNER_MODULE!)
const client = new Redis(process.env.TEST_REDIS_URL!, { maxRetriesPerRequest: 0, commandTimeout: 10000 })
const targetClient = new Redis(process.env.DLQ_GATE_URL || process.env.TEST_REDIS_URL!, {
  maxRetriesPerRequest: 0, commandTimeout: 10000,
})
const options = { prefix: process.env.QUEUE_PREFIX, skipMetasUpdate: true }
const source = new Queue('video', { ...options, connection: client })
const target = new Queue('video-dlq', { ...options, connection: targetClient })
const send = (type: string) => process.send?.({ type })
const onError = () => send('error')
client.on('error', onError)
targetClient.on('error', onError)
source.on('error', onError)
target.on('error', onError)
let scanner: ReturnType<typeof createVideoFailureScanner> | undefined
// ready/start门确保暂停的回复来自实际移交，不来自连接或脚本初始化。
process.on('message', async message => {
  try {
    if (message === 'start') {
      scanner = createVideoFailureScanner(source, target, { intervalMs: 60000, onError })
      await scanner.ready
      send('scanned')
    }
    if (message === 'stop') {
      await scanner?.close()
      await Promise.all([source.close(), target.close()])
      await Promise.all([client, targetClient].map(async redis => {
        const ended = redis.status === 'end' ? Promise.resolve() : once(redis, 'end')
        try { if (redis.status === 'ready') await redis.quit() } finally { redis.disconnect(); await ended }
      }))
      send('closed')
      process.disconnect!()
    }
  } catch { onError() }
})
await Promise.all([source.waitUntilReady(), target.waitUntilReady()])
send('ready')
