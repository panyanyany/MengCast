import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Client } from 'pg'
import { gunzipSync } from 'node:zlib'
import { integrationTargets } from '../../vitest.integration.config'
import type { PostgresDumpConnection } from '../../src/server/platform/postgres-dump'

/** 仅从既有源库白名单派生固定实例连接，不开放任意恢复库配置。 */
export function backupConnection() {
  const { databaseUrl } = integrationTargets(process.env)
  const url = new URL(databaseUrl)
  return { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), sslmode: 'disable' } satisfies PostgresDumpConnection
}

/** 只能创建及删除本次登记的随机库；权限不足立即失败，不改role或白名单。 */
export async function createRestoreHarness() {
  const source = backupConnection(), name = `shrimpreel_restore_${randomUUID().replaceAll('-', '')}`
  const client = new Client({ ...source, connectionTimeoutMillis: 3000 })
  await client.connect()
  let created = false, restored: Client | undefined
  try {
    const role = await client.query<{ allowed: boolean }>('SELECT rolcreatedb OR rolsuper AS allowed FROM pg_roles WHERE rolname=current_user')
    if (!role.rows[0]?.allowed) throw new Error('Isolated test role lacks CREATEDB')
    await client.query(`CREATE DATABASE "${name}"`)
    created = true
    return {
      source, name,
      async restore(gzip: Uint8Array) {
        const sql = gunzipSync(gzip)
        // 子进程只传PG白名单；应用全局必需env键不适用于psql。
        const child = spawn('/usr/lib/postgresql/16/bin/psql', ['--no-password', '--no-psqlrc', '--set=ON_ERROR_STOP=1'], {
          env: { PATH: process.env.PATH, PGHOST: source.host, PGPORT: String(source.port), PGDATABASE: name,
            PGUSER: source.user, PGPASSWORD: source.password, PGSSLMODE: source.sslmode } as unknown as NodeJS.ProcessEnv, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000, killSignal: 'SIGKILL',
        })
        try {
          const closed = once(child, 'close').then(([code]) => {
            if (code !== 0) throw new Error('Isolated restore failed')
          })
          // pipeline安装stdin错误处理，psql提前退出的EPIPE也必须被收集。
          const transfer = pipeline(Readable.from([sql]), child.stdin)
          const results = await Promise.allSettled([closed, transfer])
          for (const result of results) if (result.status === 'rejected') throw result.reason
        } finally {
          child.stdin.destroy()
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
        restored = new Client({ ...source, database: name, connectionTimeoutMillis: 3000 })
        await restored.connect()
        return restored
      },
      async close() {
        try {
          try { if (restored) await restored.end() }
          finally { await client.query(`DROP DATABASE "${name}" WITH (FORCE)`) }
          created = false
        } finally { await client.end() }
      },
    }
  } catch (error) {
    try { if (created) await client.query(`DROP DATABASE "${name}" WITH (FORCE)`) }
    finally { await client.end() }
    throw error
  }
}
