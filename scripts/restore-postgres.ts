type RestoreOptions = { file: string; service: string; serviceFile: string; database: string; apply?: boolean; workDirectory?: string }
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)
const relations = `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
  AND c.relkind IN ('r','p','v','m','S','f')`

/** 由原生libpq解释服务文件和TLS；不把口令、SQL内容或子进程stderr带入异常日志。 */
async function psql(options: RestoreOptions, args: string[]) {
  try {
    return await run('/usr/lib/postgresql/16/bin/psql', ['--no-password', '--no-psqlrc', '--quiet',
      `--dbname=${options.database}`, '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=sqlstate', '--set=SHOW_CONTEXT=never', ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PGSERVICE: options.service,
        PGSERVICEFILE: options.serviceFile, PGCONNECT_TIMEOUT: '3', PGAPPNAME: 'shrimpreel-restore' } as unknown as NodeJS.ProcessEnv,
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    })
  } catch (caught) {
    const error = caught as Error & { code?: string | number; signal?: string; stderr?: string }
    // execFile错误含完整stderr，可能有备份行数据；保留安全退出信息而不传播原文本。
    // eslint-disable-next-line preserve-caught-error -- 原始stderr可能含SQL行数据，只传播安全退出信息。
    throw new Error('PostgreSQL restore command failed', { cause: {
      code: typeof error.code === 'number' ? error.code : 'process-error', signal: error.signal ?? null,
      sqlState: /ERROR:\s+([0-9A-Z]{5})(?:\s|$)/.exec(error.stderr ?? '')?.[1] ?? null,
    } })
  }
}

/** 默认只核对空目标库；显式apply才以单事务导入可信PG备份，不覆盖已有业务库。 */
export async function restorePostgres(options: RestoreOptions): Promise<{ database: string; applied: boolean }> {
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(options.database ?? '')
    || ['postgres', 'template0', 'template1'].includes(options.database)) throw new Error('Explicit new target database required')
  if (!/^[A-Za-z0-9_-]+$/.test(options.service ?? '') || !isAbsolute(options.serviceFile ?? '')) {
    throw new Error('Explicit private libpq service and absolute service file required')
  }
  if (typeof options.file !== 'string' || !options.file) throw new Error('PostgreSQL gzip file required')
  const parent = resolve(options.workDirectory ?? '.tmp/restore-postgres')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(resolve(parent, 'restore-')), sql = resolve(directory, 'backup.sql')
  let failed = false, originalError: unknown
  try {
    // 流式解压到私有临时文件，避免把整个数据库备份放入内存。
    await pipeline(createReadStream(options.file), createGunzip(), createWriteStream(sql, { flags: 'wx', mode: 0o600 }))
    const file = await open(sql, 'r')
    try {
      const bytes = Buffer.alloc(256), { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (!/^--\r?\n-- PostgreSQL database dump\r?\n/.test(bytes.subarray(0, bytesRead).toString('utf8'))) {
        throw new Error('Not a PostgreSQL dump; D1 backups are not accepted')
      }
    } finally { await file.close() }
    const result = await psql(options, ['--tuples-only', '--no-align', '--command',
      `SELECT json_build_object('database',current_database(),'relations',(${relations}))`])
    const target = JSON.parse(result.stdout.trim())
    if (target.database !== options.database) throw new Error('PostgreSQL restore target mismatch')
    if (!Number.isSafeInteger(target.relations) || target.relations < 0) throw new Error('Invalid PostgreSQL target metadata')
    if (target.relations !== 0) throw new Error('PostgreSQL restore target is not empty')
    if (!options.apply) return { database: target.database, applied: false }
    // 单事务内再次拒绝非空目标；任一SQL失败回滚，不能只依赖先前的计划快照。
    const guard = `DO $$ BEGIN IF current_database()<>'${options.database}' OR (${relations})<>0
      THEN RAISE EXCEPTION 'Restore target must be empty'; END IF; END $$;`
    await psql(options, ['--single-transaction', '--command', guard, '--file', sql])
    return { database: target.database, applied: true }
  } catch (error) { failed = true; originalError = error; throw error }
  finally {
    await rm(directory, { recursive: true, force: true }).catch(cleanupError => {
      if (failed) throw new AggregateError([originalError, cleanupError], 'Restore and temporary cleanup failed', { cause: originalError })
      throw cleanupError
    })
  }
}

/** 只接受显式文件、服务和新库名；不存在默认生产目标或隐式apply。 */
async function main() {
  const args = process.argv.slice(2), options: Partial<RestoreOptions> = {}
  const names: Record<string, 'file' | 'service' | 'serviceFile' | 'database'> = { '--file': 'file', '--service': 'service', '--service-file': 'serviceFile', '--database': 'database' }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') { options.apply = true; continue }
    const key = Object.hasOwn(names, args[i]) ? names[args[i]] : undefined, value = args[++i]
    if (!key || !value || value.startsWith('--')) throw new Error('Invalid PostgreSQL restore arguments')
    options[key] = value
  }
  console.info('PostgreSQL restore', await restorePostgres(options as RestoreOptions))
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main().catch(error => { console.error('PostgreSQL restore failed', error); process.exitCode = 1 })
}
