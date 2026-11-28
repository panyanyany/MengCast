import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

/** 所有 Node 工具使用同一份实例配置；显式进程变量优先，不展开值中的美元符号。 */
export function readProjectEnvironment(input: Record<string, string | undefined> = process.env, file: string | URL = new URL('../../.env', import.meta.url)): Record<string, string | undefined> {
  let local: Record<string, string | undefined>
  try { local = parseEnv(readFileSync(file, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    local = {}
  }
  return { ...local, ...input }
}
