import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer, connect, type Socket } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { integrationTargets } from '../../vitest.integration.config'
import { parseNativeConfiguration } from '../../src/runtime/native-config'

/** 显式事件门；不能以sleep证明探针或清理完成。 */
export function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
/** 真实PG观察连接、Redis双向代理和S3HTTP；所有计数仅限本fixture。 */
export async function resourcesFixture() {
  const targets = integrationTargets(process.env), project = `resources-${randomUUID()}`
  const observer = new Pool({ connectionString: targets.databaseUrl })
  const redisSockets = new Set<Socket>(), httpSockets = new Set<Socket>()
  const requests: URL[] = [], reached = gate(), release = gate()
  let redisBlackhole = false
  let mode: 'success' | 'hold-failure' | 'timeout' = 'success'
  const redisTarget = new URL(targets.redisUrl), targetPort = Number(redisTarget.port)
  const proxy = createTcpServer(front => {
    const back = connect({ host: '127.0.0.1', port: targetPort })
    for (const socket of [front,back]) {
      redisSockets.add(socket); socket.once('close',() => redisSockets.delete(socket))
      socket.on('error',() => { front.destroy(); back.destroy() })
    }
    if (!redisBlackhole) { front.pipe(back); back.pipe(front) }
    front.once('close',() => back.destroy()); back.once('close',() => front.destroy())
  })
  const http = createHttpServer(async (request,response) => {
    requests.push(new URL(request.url!, 'http://fixture'))
    reached.resolve()
    if (mode === 'timeout') return
    if (mode === 'hold-failure') {
      await release.promise
      response.writeHead(503, { 'content-type': 'application/xml' })
      response.end('<Error><Code>ServiceUnavailable</Code><Message>fixture unavailable</Message></Error>'); return
    }
    response.setHeader('content-type','application/xml')
    response.end('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>')
  })
  http.on('connection',socket => { httpSockets.add(socket); socket.once('close',() => httpSockets.delete(socket)) })
  try {
    proxy.listen(0,'127.0.0.1'); http.listen(0,'127.0.0.1')
    await Promise.all([once(proxy,'listening'),once(http,'listening')])
    const proxyAddress = proxy.address(), httpAddress = http.address()
    if (!proxyAddress || typeof proxyAddress === 'string' || !httpAddress || typeof httpAddress === 'string') throw new Error('Missing fixture address')
    redisTarget.port = String(proxyAddress.port)
    const configuration = parseNativeConfiguration({ DEPLOY_TARGET: 'vps', APP_ENV: 'development',
      SITE_URL: 'http://localhost:3000', API_URL: 'http://localhost:3001', DATABASE_URL: targets.databaseUrl,
      REDIS_URL: redisTarget.toString(), R2_ENDPOINT: `http://127.0.0.1:${httpAddress.port}`, R2_BUCKET_NAME: 'fixture-bucket',
      R2_ACCESS_KEY_ID: 'synthetic-access', R2_SECRET_ACCESS_KEY: 'synthetic-secret',
      SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
      PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' },
    { project, listen: { host: '127.0.0.1', port: 3001 }, limits: {
      auth: { count: 30,seconds: 60 }, upload: { count: 20,seconds: 60 },
      generation: { count: 10,seconds: 60 }, diagnostics: { count: 30,seconds: 60 } } })
    const pids = async () => (await observer.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE application_name=$1',[project])).rows.map(row => row.pid)
    return { configuration, requests, reached, release, pids, redisSockets, httpSockets,
      mode(value: typeof mode) { mode = value },
      /** 保持TCP连接但停止双向转发，模拟命令永远不返回。 */
      blackholeRedis() { redisBlackhole = true; for (const socket of redisSockets) socket.unpipe() },
      /** 重新允许连接，只销毁本fixture代理的socket。 */
      restoreRedis() { redisBlackhole = false; for (const socket of redisSockets) socket.destroy() },
      async close() {
        release.resolve()
        for (const socket of [...redisSockets,...httpSockets]) socket.destroy()
        try { await Promise.all([new Promise<void>(done => proxy.close(() => done())),
          new Promise<void>(done => http.close(() => done()))]) } finally { await observer.end() }
      } }
  } catch (error) {
    release.resolve(); for (const socket of [...redisSockets,...httpSockets]) socket.destroy()
    proxy.close(); http.close()
    try { await observer.end() } catch (cleanupError) {
      throw new AggregateError([error,cleanupError], 'Resource fixture setup and cleanup failed', { cause: cleanupError })
    }
    throw error
  }
}
