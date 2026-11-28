import { fork } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript'

/** 只转译两份已接受产品模块；依赖变化立即拒绝，原源及输出SHA留证。 */
export async function compileWorker() {
  await mkdir('.tmp/static-frontend-vps-api/S46.1.6', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/S46.1.6-runtime-'))
  const manifest: Record<string, { source: string; output: string }> = {}
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  for (const name of ['queue', 'bullmq-worker']) {
    const source = await readFile(`src/server/platform/${name}.ts`, 'utf8')
    let output = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText
    if (/\bimport\s*\(/.test(output)) throw new Error('Unexpected dynamic worker dependency')
    output = output.replace(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g, (match, dependency: string) => {
      if (dependency === 'bullmq') return match
      if (dependency !== './queue') throw new Error('Unexpected worker dependency')
      return "from './queue.mjs'"
    })
    manifest[name] = { source: sha(source), output: sha(output) }
    await writeFile(`${directory}/${name}.mjs`, output)
  }
  await writeFile('.tmp/static-frontend-vps-api/S46.1.6/compiled-manifest.json', JSON.stringify(manifest, null, 2))
  return { directory, moduleUrl: pathToFileURL(`${directory}/bullmq-worker.mjs`).href }
}

/** IPC保留历史，退出Promise先注册；超时只判失败，不推断租约状态。 */
export function launchWorker(moduleUrl: string, prefix: string, mode: 'hold' | 'complete') {
  const child = fork(resolve('tests/integration/fixtures/bullmq-worker-child.ts'), [], {
    env: { ...process.env, WORKER_MODULE: moduleUrl, QUEUE_PREFIX: prefix, WORKER_MODE: mode }, silent: true,
  })
  const messages = new Map<string, unknown>()
  const bus = new EventEmitter()
  let ended = false
  child.on('message', payload => {
    if (typeof payload === 'object' && payload && 'type' in payload && typeof payload.type === 'string') {
      messages.set(payload.type, payload)
      bus.emit('change')
    }
  })
  const exited = once(child, 'exit')
  child.once('exit', () => { ended = true; bus.emit('change') })
  return { child, exited,
    async wait(type: string) {
      return new Promise<unknown>((resolveWait, reject) => {
        const cleanup = () => { clearTimeout(timer); bus.off('change', check) }
        const check = () => {
          if (messages.has(type)) { cleanup(); resolveWait(messages.get(type)) }
          else if (ended || messages.has('error')) { cleanup(); reject(new Error('Worker child failed')) }
        }
        const timer = setTimeout(() => { cleanup(); reject(new Error(`Worker child timeout: ${type}`)) }, 120000)
        bus.on('change', check)
        check()
      })
    },
    async kill() { if (!ended) child.kill('SIGKILL'); return exited },
  }
}
