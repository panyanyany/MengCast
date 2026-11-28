import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import Redis from 'ioredis'

/** 仅新建的loopback Redis子进程；不连接或停止现有 Redis 实例。 */
export async function openOwnedRedis(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const reservation = createServer().listen(0, '127.0.0.1'); await once(reservation, 'listening')
  const address = reservation.address(); if (!address || typeof address === 'string') throw new Error('No owned Redis port')
  const port = address.port; await new Promise<void>(done => reservation.close(() => done()))
  const config = resolve(directory, 'redis.conf')
  await writeFile(config, `bind 127.0.0.1\nport ${port}\nprotected-mode yes\ndir ${resolve(directory)}\nappendonly yes\nappendfsync everysec\nmaxmemory-policy noeviction\nsave ""\ndaemonize no\n`, { mode: 0o600 })
  let child: ReturnType<typeof spawn> | undefined
  let exited: Promise<unknown> | undefined
  const url = `redis://127.0.0.1:${port}/0`
  async function start() {
    if (child && child.exitCode === null && child.signalCode === null) throw new Error('Owned Redis already running')
    child = spawn('redis-server', [config], { stdio: 'ignore' })
    exited = once(child, 'exit'); child.on('error', () => {})
    const client = new Redis(url, { lazyConnect: true, retryStrategy: null, maxRetriesPerRequest: 0, connectTimeout: 300 })
    client.on('error', () => {})
    try {
      const until = Date.now() + 10000
      while (true) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Owned Redis failed startup')
        try { await client.connect(); await client.ping(); break } catch (error) {
          if (Date.now() > until) throw error
          await new Promise(done => setTimeout(done, 30))
        }
      }
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited?.catch(() => {})
      throw error
    } finally { client.disconnect() }
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const client = new Redis(url, { retryStrategy: null, maxRetriesPerRequest: 0 })
    client.on('error', () => {})
    try {
      // 正常SHUTDOWN强制刷AOF；只声称stop/start恢复，不声称everysec即时崩溃零丢失。
      await client.call('SHUTDOWN', 'NOSAVE').catch(error => {
        if (!(error instanceof Error) || !/closed|ended|connect/i.test(error.message)) throw error
      })
      await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('Owned Redis stop timeout')), 10000).unref())])
      if (child.exitCode !== 0) throw new Error('Owned Redis shutdown failed')
    } finally { client.disconnect() }
  }
  await start()
  return { url, port, start, stop, pid: () => child?.pid }
}
