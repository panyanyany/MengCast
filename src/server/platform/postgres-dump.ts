import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'

/** 体检与备份共用实际执行路径，避免PATH中的其他版本造成误判。 */
export const POSTGRES_DUMP_BINARY = '/usr/lib/postgresql/16/bin/pg_dump'

/** 只给子进程PG变量，不把连接URL或口令拼入argv和错误文本。 */
interface PostgresDumpFields {
  host: string
  port: number
  database: string
  user: string
  password: string
  sslmode: 'disable' | 'require' | 'verify-full'
}

/** 保留既有结构调用；新宿主交给原生libpq服务文件解释全部TLS/连接参数。 */
export type PostgresDumpConnection = PostgresDumpFields | { service: string; serviceFile: string }

/** 固定PG16工具，stderr不传播可能含敏感标识的原文。 */
export async function dumpPostgresSnapshot(connection: PostgresDumpConnection, schema: string, snapshot: string, file: string) {
  const quotePattern = (value: string) => `"${value.replaceAll('"', '""')}"`
  // 原生service文件避免自造URI转换；凭据/TLS参数不进入argv，也不继承父进程PG变量。
  const environment = 'service' in connection
    ? { PATH: process.env.PATH, PGSERVICE: connection.service, PGSERVICEFILE: connection.serviceFile }
    : { PATH: process.env.PATH,PGHOST: connection.host,PGPORT: String(connection.port),PGDATABASE: connection.database,
      PGUSER: connection.user,PGPASSWORD: connection.password,PGSSLMODE: connection.sslmode }
  // 项目全局ProcessEnv声明含应用必需键，子进程只接受下面显式白名单。
  const child = spawn(POSTGRES_DUMP_BINARY, [
    '--no-password', '--strict-names', '--format=plain', '--no-owner', '--no-privileges',
    `--schema=${quotePattern(schema)}`, `--exclude-table-data=${quotePattern(schema)}.sessions`, `--snapshot=${snapshot}`,
  ], { env: environment as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, killSignal: 'SIGKILL' })
  const completion = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(signal ? 'PostgreSQL dump interrupted' : 'PostgreSQL dump failed')))
  })
  const destination = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  try {
    // allSettled同时收完两条失败通道，防止早抛导致未处理拒绝或提前释放快照。
    const transfer = pipeline(child.stdout, createGzip(), destination).catch(error => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      throw error
    })
    const results = await Promise.allSettled([transfer, completion])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  } finally {
    child.stdout.destroy()
    destination.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}
