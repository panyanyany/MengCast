import wrangler from 'wrangler'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { readProjectEnvironment } from '../src/build/project-environment.ts'
import { workerEnvironment } from '../src/build/worker-environment.ts'

/** 复用 Wrangler 本地运行时，只在内存中传递已合并的应用参数和密钥。 */
export async function startProjectWorker(options: { config: string; port: number; inspectorPort?: number; origin?: string; persistTo?: string }, input = readProjectEnvironment()) {
  process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false'
  const config = wrangler.unstable_readConfig({ config: options.config })
  const { bindings } = workerEnvironment(config.vars ?? {}, input)
  // 显式绑定优先于 Wrangler 的自动推断；不生成包含密钥的临时配置。
  return wrangler.unstable_startWorker({
    config: options.config,
    bindings,
    dev: {
      remote: false,
      server: { hostname: '127.0.0.1', port: options.port },
      inspector: { hostname: '127.0.0.1', port: options.inspectorPort },
      origin: options.origin ? { hostname: new URL(options.origin).hostname, secure: new URL(options.origin).protocol === 'https:' } : undefined,
      persist: options.persistTo,
    },
  })
}

/** 停止时等待运行时释放监听端口和本地存储。 */
async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string', default: 'dist/server/wrangler.json' },
    port: { type: 'string', default: '8787' },
    'persist-to': { type: 'string', default: '.wrangler/state' },
    'inspector-port': { type: 'string' },
    origin: { type: 'string' },
  } })
  const worker = await startProjectWorker({ config: values.config, port: Number(values.port), persistTo: values['persist-to'], inspectorPort: values['inspector-port'] ? Number(values['inspector-port']) : undefined, origin: values.origin })
  const stop = () => { void worker.dispose().catch(error => { console.error(error); process.exitCode = 1 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try { await worker.ready }
  catch (error) { await worker.dispose(); throw error }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main().catch(error => { console.error('Worker development failed', error); process.exitCode = 1 })
}
