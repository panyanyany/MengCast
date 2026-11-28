import { postgresErrorLogValue } from '../server/postgres-diagnostics'
import { readFile } from 'node:fs/promises'
import { openNativeApiHost } from './native-api-host'
import { parseNativeHostInput } from './native-host-input'
import { NativeConfigurationError } from './native-config-values'
import { runNativeProcess } from './native-process'

/** 实际Node入口只启动API；信号等待在途请求，不加载消费者或定时器。 */
async function main() {
  if (process.argv.length !== 3) throw new NativeConfigurationError('hostFile', 'one private JSON path required')
  const input = parseNativeHostInput(process.env, await readFile(process.argv[2], 'utf8'))
  await runNativeProcess('Native API', async signal => {
    const host = await openNativeApiHost(input.configuration, { ...input, signal,
      onHttpError(error) { console.error('Native API request failed', postgresErrorLogValue(error)) } })
    console.info('Native API listening', { port: host.port })
    return host
  })
}

void main().catch(error => {
  console.error('Native API failed', postgresErrorLogValue(error))
  process.exitCode = 1
})
