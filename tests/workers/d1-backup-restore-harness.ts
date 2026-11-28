import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`

/** 使用成熟恢复命令与唯一D1本地state；不读取或修改预览持久目录。 */
export async function createD1RestoreHarness() {
  const parent = resolve('.tmp/static-frontend-vps-api/S48-restore')
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, 'case-'))
  const config = relative(process.cwd(), join(directory, 'wrangler.json'))
  const database = 'isolated-backup-restore'
  const state = join(directory, 'state')
  const archive = join(directory, `${basename(directory)}.sql.gz`)
  // 现有脚本固定解压目录；随机文件名避免争用，只清理本案例的准确文件。
  const extracted = resolve('.tmp/restore-d1', basename(archive).replace(/\.gz$/, ''))
  const childOptions = { cwd: process.cwd(), encoding: 'utf8' as const, timeout: 120_000, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 * 1024 }
  const wrangler = async (args: string[]) => {
    const result = await exec(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', database,
      '--local', '-c', config, '--persist-to', state, '--json', ...args], childOptions)
    return JSON.parse(result.stdout) as Array<{ results: Record<string, unknown>[] }>
  }
  try {
    await writeFile(config, JSON.stringify({ name: 'isolated-backup-restore', compatibility_date: '2026-10-01',
      d1_databases: [{ binding: 'DB', database_name: database, database_id: '00000000-0000-4000-8000-000000000048' }] }))
    return {
      /** CLI自行检查空库、解压真实gzip、导入SQL；不套SQLite shim。 */
      async restore(bytes: Uint8Array) {
        await writeFile(archive, bytes)
        await exec(process.execPath, ['scripts/restore-d1.ts', '--file', archive, '--local', '--config', config,
          '--database', database, '--persist-to', state, '--apply'], childOptions)
      },
      async snapshot(tables: string[]) {
        const file = join(directory, 'snapshot.sql')
        await writeFile(file, tables.map(table => `SELECT * FROM ${ident(table)};`).join('\n'))
        const results = await wrangler(['--file', file])
        if (results.length !== tables.length) throw new Error('D1恢复快照结果数量不匹配')
        return Object.fromEntries(tables.map((table, index) => [table, results[index].results]))
      },
      async schema() {
        const [result] = await wrangler(['--command', "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name"])
        return result.results
      },
      async close() { await Promise.all([rm(directory, { recursive: true, force: true }), rm(extracted, { force: true })]) },
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
