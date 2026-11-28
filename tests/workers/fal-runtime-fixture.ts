import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createTestHarness } from 'wrangler'
import { expect, vi } from 'vitest'
import { site } from '../../src/config/site'
import { backupKey } from '../../src/server/backup'
import { ledgerStatements } from '../../src/server/credits'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'

/** 完整freshbuild字节复制和透明queue观察器，不修改built默认处理/实际batch/env/ctx。 */
export async function setupFalRuntime(malformed = false, output?: { url: string }, provider: 'fal' | 'nanoapi' | 'yir' = 'fal') {
  if (output) {
    const url = new URL(output.url)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/output.mp4'
      || url.search || url.hash || url.username || url.password) throw new Error('Invalid isolated output URL')
  }
  const base = mkdtempSync(resolve('.tmp/static-frontend-vps-api/fal-runtime-'))
  cpSync('dist/workers/server', resolve(base, 'built'), { recursive: true })
  writeFileSync(resolve(base, 'observer.mjs'), `import actual from './built/index.js'; export * from './built/index.js';
    export default { ...actual, async queue(batch,env,ctx) { await actual.queue(batch,env,ctx);
      console.log('runtime-fal-consumed', batch.messages.map(message=>({id:message.id,generationId:message.body?.generationId,kind:message.body?.kind}))) } };`)
  const config = JSON.parse(readFileSync('dist/workers/server/wrangler.json', 'utf8'))
  config.main = resolve(base, 'observer.mjs'); config.assets.directory = resolve('dist/workers/server', config.assets.directory)
  for (const db of config.d1_databases) db.migrations_dir = resolve('dist/workers/server', db.migrations_dir)
  writeFileSync(resolve(base, 'wrangler.json'), JSON.stringify(config))
  const keys = readFileSync('.env.example', 'utf8').split('\n').flatMap(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1] ?? [])
  const secrets = { ...Object.fromEntries(keys.map(key => [key, ''])), SESSION_SECRET: 'isolated-fal-runtime-session-secret', FAL_KEY: 'isolated-fal-runtime-key', NANOAPI_API_KEY: 'isolated-nano-runtime-key', YIR_API_KEY: 'isolated-yir-runtime-key' }
  const original = globalThis.fetch, posts: Array<{ endpoint: string; body: string }> = [], denied: string[] = []
  let statusReads = 0, scenePosted = false, fileComplete = false
  const fileExpiresAt = Math.floor(Date.now() / 1000) + 3600
  const sceneBytes = Buffer.from('runtime-scene-bytes'), parts: Uint8Array[] = [], gatewayCalls: string[] = []
  const outputReads: Array<{ url: string; length: string | null; transfer: string | null }> = []
  let allowedOrigin: string | undefined
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const endpoint = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, url = new URL(endpoint)
    if (url.origin === allowedOrigin) return original(input, init)
    if (output && endpoint === output.url && (!init?.method || init.method === 'GET')) {
      const response = await original(input, init)
      outputReads.push({ url: endpoint, length: response.headers.get('content-length'), transfer: response.headers.get('transfer-encoding') })
      return response
    }
    if (url.origin === 'https://gateway.yir.ai') gatewayCalls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    if (output && ['https://runtime.synthetic/scene.png', 'https://runtime.synthetic/movie.mp4'].includes(endpoint))
      return original(endpoint.endsWith('/scene.png') ? new URL('/scene.png', output.url) : output.url, init)
    if (endpoint === 'https://gateway.yir.ai/v1/images/generations' && init?.method === 'POST') {
      posts.push({ endpoint, body: await new Response(init.body).text() }); scenePosted = true
      return Response.json({ id: 'runtime-scene' }, { status: 202 })
    }
    if (endpoint === 'https://gateway.yir.ai/v1/jobs/runtime-scene/status?wait=0') return Response.json({ status: 'succeeded' })
    if (endpoint === 'https://gateway.yir.ai/v1/jobs/runtime-scene') return Response.json({ id: 'runtime-scene', status: 'succeeded',
      result: { availability: 'available', files: [{ url: 'https://runtime.synthetic/scene.png', media_type: 'image/png' }] },
      billing: { status: 'settled', total_charged_by_yir: 0 } })
    if (endpoint === 'https://gateway.yir.ai/v1/files' && init?.method === 'POST') return Response.json({ files: [{ id: 'runtime-file' }] })
    if (endpoint === 'https://gateway.yir.ai/v1/files/runtime-file/complete' && init?.method === 'POST') { fileComplete = true; return Response.json({}) }
    if (endpoint === 'https://gateway.yir.ai/v1/files/runtime-file') {
      const expires = fileExpiresAt
      return Response.json({ id: 'runtime-file', object: 'file', name: 'scene-generation.png', media_type: 'image/png', size: sceneBytes.length,
        status: fileComplete ? 'ready' : 'pending_upload', expires_at: expires,
        upload: fileComplete ? undefined : { type: 'multipart', expires_at: expires - 300,
          parts: [{ part_number: 1, size: sceneBytes.length, url: 'https://upload.runtime.synthetic/part?signature=isolated' }] } })
    }
    if (endpoint === 'https://upload.runtime.synthetic/part?signature=isolated' && init?.method === 'PUT') {
      if (new Headers(init.headers).has('authorization')) throw new Error('Gateway authorization leaked to Files part')
      parts.push(new Uint8Array(await new Response(init.body).arrayBuffer())); return new Response(null)
    }
    if ((endpoint === 'https://api.nanoapi.ai/v1/tasks' || endpoint === 'https://gateway.yir.ai/v1/videos/generations') && init?.method === 'POST') {
      posts.push({ endpoint, body: await new Response(init.body).text() })
      return new Response(malformed ? '{bad' : JSON.stringify(provider === 'nanoapi' ? { data: { id: 'runtime-paid' } } : { id: 'runtime-paid' }), { status: 202 })
    }
    if (endpoint === 'https://api.nanoapi.ai/v1/tasks/runtime-paid' && (!init?.method || init.method === 'GET')) {
      statusReads++; return Response.json({ data: { id: 'runtime-paid', status: output ? 'succeeded' : 'running',
        outputs: output ? [{ url: output.url }] : [], billing: { charged: '0.12' } } })
    }
    if (endpoint === 'https://gateway.yir.ai/v1/jobs/runtime-paid/status?wait=0' && (!init?.method || init.method === 'GET')) {
      statusReads++; return Response.json({ status: output ? 'succeeded' : 'running' })
    }
    if (output && endpoint === 'https://gateway.yir.ai/v1/jobs/runtime-paid' && (!init?.method || init.method === 'GET'))
      return Response.json({ id: 'runtime-paid', status: 'succeeded', result: { availability: 'available', files: [{ url: scenePosted ? 'https://runtime.synthetic/movie.mp4' : output.url, media_type: 'video/mp4' }] }, billing: { status: 'settled', total_charged_by_yir: 0 } })
    if (url.origin === 'https://queue.fal.run' && url.pathname === `/${site.video.falModel}` && init?.method === 'POST') {
      posts.push({ endpoint, body: await new Response(init.body).text() })
      return new Response(malformed ? '{bad' : JSON.stringify({ request_id: 'runtime-paid', status_url: 'https://queue.fal.run/frozen/status', response_url: 'https://queue.fal.run/frozen/result' }), { status: 202 })
    }
    if (endpoint === 'https://queue.fal.run/frozen/status' && (!init?.method || init.method === 'GET')) { statusReads++; return Response.json({ status: output ? 'COMPLETED' : 'IN_QUEUE' }) }
    if (output && endpoint === 'https://queue.fal.run/frozen/result' && (!init?.method || init.method === 'GET')) return Response.json({ video: { url: output.url } })
    denied.push(url.origin); throw new Error('Unexpected external HTTP in Fal runtime test')
  })
  const harness = createTestHarness({ workers: [{ configPath: resolve(base, 'wrangler.json'), secrets, vars: { EMAIL_FROM: '', ADMIN_EMAILS: '' } }] })
  try {
    const { url } = await harness.listen(); allowedOrigin = url.origin
    const worker = harness.getWorker<Env>(), env = await worker.getEnv()
    for (const [key, value] of Object.entries(secrets)) if (Reflect.get(env, key) !== value) throw new Error(`Secret isolation failed: ${key}`)
    await worker.applyD1Migrations('DB')
    await env.MEDIA.put(backupKey(new Date().toISOString().slice(0, 10)), 'isolated-existing-backup')
    const now = new Date().toISOString(), duration = site.durations[0], style = site.styles[0]
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,email,created_at) VALUES('owner','owner@example.test',?)").bind(now),
      env.DB.prepare("INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,created_at,write_state) VALUES('upload','owner','uploads/original','image/png',1,?,'ready')").bind(now),
      ...ledgerStatements(env.DB, { userId: 'owner', delta: 20, reason: 'purchase', idempotencyKey: 'runtime-grant' }, now),
    ])
    await createD1GenerationCreateStore(env.DB).create({ id: 'generation', userId: 'owner', templateId: style.id,
      durationId: duration.id, durationSeconds: duration.seconds, creditsCost: 3, uploadId: 'upload', provider, providerMeta: null, now, dailyCap: 0 })
    const completedIds = (kind: string, generationId = 'generation') => harness.getLogs().flatMap(log => log.message.includes('runtime-fal-consumed')
      ? [...log.message.matchAll(/id:\s*'([^']+)'[\s\S]*?generationId:\s*'([^']+)'[\s\S]*?kind:\s*'(submit|poll)'/g)]
        .filter(match => match[2] === generationId && match[3] === kind).map(match => match[1]!) : [])
    const wait = async (kind: string, previous: string[], generationId = 'generation') => {
      await expect.poll(() => completedIds(kind, generationId).filter(id => !previous.includes(id)).length, { timeout: 15_000 }).toBeGreaterThan(0)
    }
    return { logs: () => harness.getLogs().filter(log => log.message.includes('video job failed')), env, worker, posts, parts, gatewayCalls, sceneBytes, denied, outputReads, now, completedIds, wait, statusReads: () => statusReads,
      row: () => env.DB.prepare("SELECT * FROM generations WHERE id='generation'").first(),
      plan: () => env.DB.prepare("SELECT * FROM generation_submissions WHERE generation_id='generation'").first(),
      /** 等真实after日志，不能用send返回、固定sleep或HTTP标记推断消费结束。 */
      async send(kind: 'submit' | 'poll', generationId = 'generation') {
        const before = completedIds(kind, generationId)
        await env.VIDEO_QUEUE.send({ kind, generationId })
        await wait(kind, before, generationId)
      },
      scheduled: () => worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date() }),
      close: async () => { try { await harness.close() } finally { spy.mockRestore() } },
    }
  } catch (error) { try { await harness.close() } finally { spy.mockRestore() }; throw error }
}
