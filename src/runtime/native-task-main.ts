import { postgresErrorLogValue } from '../server/postgres-diagnostics'
import { readFile } from 'node:fs/promises'
import { openNativeTaskHost } from './native-task-host'
import { parseNativeTaskInput } from './native-task-input'
import { NativeConfigurationError } from './native-config-values'
import { runNativeProcess } from './native-process'

/** 独立任务入口只启动消费者和维护；不监听HTTP，信号复用已验证的排空链。 */
async function main() {
  if (process.argv.length !== 3) throw new NativeConfigurationError('hostFile', 'one private JSON path required')
  const input = parseNativeTaskInput(process.env, await readFile(process.argv[2], 'utf8'))
  await runNativeProcess('Native task', async signal => {
    const host = await openNativeTaskHost(input.configuration, { ...input, signal, ...input.task,
      onError(error) { console.error('Native task operation failed', postgresErrorLogValue(error)) } })
    console.info('Native task host ready')
    return host
  })
}
void main().catch(error => { console.error('Native task failed', postgresErrorLogValue(error)); process.exitCode = 1 })
