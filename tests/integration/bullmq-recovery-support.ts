import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript'
import { expect } from 'vitest'

/** 只暂停本例连接的回复；独立直连可证明Lua写入已真实发生。 */
export async function replyGate(url: string) {
  const target = new URL(url)
  const upstreamPort = Number(target.port)
  const sockets = new Set<Socket>()
  const pending: (() => void)[] = []
  let holding = false
  let closing = false
  const track = (socket: Socket) => {
    socket.setNoDelay(true)
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    return socket
  }
  const server = createServer(incoming => {
    if (closing) { incoming.destroy(); return }
    track(incoming)
    const upstream = track(connect({ host: target.hostname, port: upstreamPort }))
    incoming.pipe(upstream)
    upstream.on('data', bytes => {
      if (holding) { pending.push(() => { if (!incoming.destroyed) incoming.write(bytes) }) }
      else incoming.write(bytes)
    })
    incoming.on('close', () => upstream.destroy())
    upstream.on('close', () => incoming.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing gate port')
  target.port = String(address.port)
  return {
    url: target.toString(),
    blocked() { return pending.length > 0 },
    hold() { holding = true },
    release() { holding = false; for (const write of pending.splice(0)) write() },
    async close() {
      closing = true
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
        socket.once('close', resolve)
        socket.destroy()
      })))
      await closed
      expect(sockets.size).toBe(0)
    },
  }
}

/** 只转译当前三份接受模块，未知依赖立即拒绝；不构建或替换产品实现。 */
export async function compileScanner() {
  const directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/S46.1.4-runtime-'))
  const names = ['queue', 'bullmq-failures', 'bullmq-failure-scanner']
  const sha = (data: string) => createHash('sha256').update(data).digest('hex')
  const manifest: Record<string, { source: string; output: string }> = {}
  for (const name of names) {
    const source = await readFile(`src/server/platform/${name}.ts`, 'utf8')
    let output = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText
    if (/\bimport\s*\(/.test(output)) throw new Error('Unexpected dynamic scanner dependency')
    output = output.replace(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g, (match, dependency: string) => {
      if (dependency === 'node:crypto') return match
      if (!names.some(allowed => dependency === `./${allowed}`)) throw new Error('Unexpected scanner dependency')
      return `from '${dependency}.mjs'`
    })
    manifest[name] = { source: sha(source), output: sha(output) }
    await writeFile(`${directory}/${name}.mjs`, output)
  }
  await writeFile(`${directory}/manifest.json`, JSON.stringify(manifest, null, 2))
  await mkdir('.tmp/static-frontend-vps-api/S46.1.4', { recursive: true })
  await writeFile('.tmp/static-frontend-vps-api/S46.1.4/compiled-manifest.json', JSON.stringify(manifest, null, 2))
  return { directory, moduleUrl: pathToFileURL(`${directory}/bullmq-failure-scanner.mjs`).href, manifest }
}
