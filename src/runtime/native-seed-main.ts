import { readFile } from 'node:fs/promises'
import { parseNativeHostInput } from './native-host-input'
import { seedNativeDevelopment } from './native-development-seed'

/** 与API共用私有配置校验；只接受一个宿主文件，不在CLI传递凭据。 */
async function main() {
  if (process.argv.length !== 3) throw new Error('One private host JSON path required')
  const input = parseNativeHostInput(process.env, await readFile(process.argv[2], 'utf8'))
  const result = await seedNativeDevelopment(input.configuration, input.dump.schema)
  console.info('Native development seed complete', { migrations: result.applied.length, templates: result.uploaded })
}
void main().catch(error => { console.error('Native development seed failed', error); process.exitCode = 1 })
