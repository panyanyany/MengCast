import { createYirProvider } from '../../src/server/video/yir'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { defaultStyle } from '../../src/config/site'
import { createFalProvider } from '../../src/server/video/fal'
import { createD1GenerationSubmissionStore } from '../../src/server/platform/database/d1-generation-submission-store'
import { setupFalRuntime } from './fal-runtime-fixture'

it('透明观察包装下实际queue唯一POST及真实poll，重复submit等新message完成后仍零重复付费', async () => {
  const f = await setupFalRuntime()
  try {
    await f.send('submit')
    expect(await f.row()).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: 'runtime-paid' })
    const plan = await f.plan()
    expect(plan).toMatchObject({ phase: 'accepted', request_id: 'runtime-paid', provider: 'fal', stage: 'single' })
    expect(f.posts).toHaveLength(1)
    expect(f.posts[0]).toEqual({ endpoint: plan?.endpoint, body: plan?.raw_body })
    // 此处仅证明计划与实际字节相同；逐字独立输入期望由Fal真实HTTP专项承担。
    const firstIds = f.completedIds('submit')
    await f.send('submit')
    expect(f.completedIds('submit').some(id => !firstIds.includes(id))).toBe(true)
    expect(f.posts).toHaveLength(1); expect(await f.plan()).toEqual(plan)
    await f.send('poll')
    expect(f.statusReads()).toBeGreaterThan(0); expect(f.denied).toEqual([])
    expect(await f.env.DB.prepare("SELECT credits FROM users WHERE id='owner'").first()).toEqual({ credits: 17 })
    expect(await f.env.DB.prepare("SELECT delta,reason,idempotency_key FROM credit_ledger ORDER BY idempotency_key").all())
      .toMatchObject({ results: [{ delta: -3, reason: 'generation', idempotency_key: 'generation:generation' }, { delta: 20, reason: 'purchase', idempotency_key: 'runtime-grant' }] })
  } finally { await f.close() }
})

it('坏JSON成unknown；unknown/inflight均待新message完成门后断言无POST，45分钟原路唯一退款', async () => {
  const f = await setupFalRuntime(true)
  try {
    await f.send('submit')
    expect(await f.plan()).toMatchObject({ phase: 'unknown' })
    expect(await f.row()).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: null })
    await f.send('submit'); expect(f.posts).toHaveLength(1)
    await f.env.DB.prepare("UPDATE generation_submissions SET phase='inflight' WHERE generation_id='generation'").run()
    await f.send('submit'); expect(f.posts).toHaveLength(1)
    await f.env.DB.prepare("UPDATE generations SET created_at='2000-01-01',updated_at='2000-01-01' WHERE id='generation'").run()
    await f.scheduled()
    await expect.poll(() => f.row(), { timeout: 10_000 }).toMatchObject({ status: 'failed', error_code: 'timeout', refunded: 1 })
    expect(await f.env.DB.prepare("SELECT credits FROM users WHERE id='owner'").first()).toEqual({ credits: 20 })
    expect((await f.env.DB.prepare("SELECT remaining FROM credit_grants").all()).results).toEqual([{ remaining: 20 }])
    expect((await f.env.DB.prepare("SELECT delta,reason,idempotency_key FROM credit_ledger WHERE reason='generation_refund'").all()).results)
      .toEqual([{ delta: 3, reason: 'generation_refund', idempotency_key: 'generation_refund:generation' }])
    await f.send('submit'); expect(f.posts).toHaveLength(1)
  } finally { await f.close() }
})

it('accepted实际本地应用故障经scheduled重投submit恢复，当前style无效也不重POST', async () => {
  const f = await setupFalRuntime()
  try {
    await f.env.DB.prepare(`CREATE TRIGGER reject_apply BEFORE UPDATE OF provider_request_id ON generations
      WHEN NEW.provider_request_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'worker_fal_apply_rejected'); END`).run()
    await f.send('submit')
    const before = await f.plan()
    expect(before).toMatchObject({ phase: 'accepted', request_id: 'runtime-paid' })
    expect(await f.row()).toMatchObject({ provider_request_id: null, status: 'processing' })
    await f.env.DB.exec('DROP TRIGGER reject_apply')
    await f.env.DB.prepare("UPDATE generations SET template_id='gone',updated_at=? WHERE id='generation'")
      .bind(new Date(Date.now() - 6 * 60_000).toISOString()).run()
    const seen = f.completedIds('submit')
    await f.scheduled(); await f.wait('submit', seen)
    expect(await f.row()).toMatchObject({ status: 'processing', provider_request_id: 'runtime-paid', attempts: 1 })
    expect(await f.plan()).toEqual(before); expect(f.posts).toHaveLength(1)
  } finally { await f.close() }
})

it('prepared先于当前style读取，真实冻结body执行；legacy processing无plan不因无效style误退款', async () => {
  const f = await setupFalRuntime()
  try {
    const frozen = await createFalProvider(f.env).prepareInitial({ generationId: 'generation', style: defaultStyle,
      durationSeconds: 5, imageUrl: 'https://frozen.example/image', sourceVideoUrl: 'https://frozen.example/source',
      sourceVideoKey: 'templates/frozen', webhookUrl: 'https://frozen.example/callback', meta: {} })
    const store = createD1GenerationSubmissionStore(f.env.DB)
    await store.prepare({ generation_id: 'generation', user_id: 'owner', plan_id: 'frozen-plan', provider: 'fal', stage: 'single',
      schema_version: 1, endpoint: frozen.endpoint, raw_body: frozen.rawBody, auth_identity: frozen.authIdentity,
      idempotency_key: null, continuation_body: null, now: f.now })
    await f.env.DB.prepare("UPDATE generations SET template_id='gone' WHERE id='generation'").run()
    await f.send('submit')
    expect(f.posts).toEqual([{ endpoint: frozen.endpoint, body: frozen.rawBody }])
    // 可信旧来源fixture不伪造服务商成功；本case另一个无plan任务只验证资格拒绝。
    await f.env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,
      provider,status,attempts,created_at,updated_at) VALUES('legacy','owner','gone','gone',5,0,'upload','fal','processing',1,?,?)`).bind(f.now, f.now).run()
    const prior = await f.env.DB.prepare("SELECT * FROM generations WHERE id='legacy'").first()
    await f.send('submit', 'legacy')
    expect(f.posts).toHaveLength(1)
    expect(await f.env.DB.prepare("SELECT * FROM generations WHERE id='legacy'").first()).toEqual(prior)
  } finally { await f.close() }
})

it('持久Fal计划经实际queue完成、真实R2字节与通知；错配计划不外发，无计划历史仅诊断不外发', async () => {
  const bytes = Buffer.from('isolated-fal-poll-output')
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Length': bytes.length, Connection: 'close' }); response.end(bytes)
  })
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  let f: Awaited<ReturnType<typeof setupFalRuntime>> | undefined
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated output port')
    f = await setupFalRuntime(false, { url: `http://127.0.0.1:${address.port}/output.mp4` })
    await f.send('submit')
    const accepted = await f.row(), plan = await f.plan()
    if (!accepted || !plan) throw new Error('Missing actual accepted generation')
    // 已有计划错配不许退回旧provider.status；真实消费after门证明消息确已处理。
    await f.env.DB.prepare("UPDATE generations SET provider_request_id='mismatch' WHERE id='generation'").run()
    await f.send('poll'); expect(f.statusReads()).toBe(0)
    expect(await f.env.MEDIA.get('outputs/owner/generation.mp4')).toBeNull()
    await f.env.DB.prepare("UPDATE generations SET provider_request_id=? WHERE id='generation'").bind(accepted.provider_request_id).run()
    await f.send('poll')
    expect(await f.row()).toMatchObject({ status: 'succeeded', output_r2_key: 'outputs/owner/generation.mp4', refunded: 0 })
    const object = await f.env.MEDIA.get('outputs/owner/generation.mp4')
    expect(object && Buffer.from(await object.arrayBuffer())).toEqual(bytes)
    expect(await f.env.DB.prepare("SELECT status FROM email_outbox WHERE template='generation_succeeded'").first()).toEqual({ status: 'skipped' })
    expect(await f.env.DB.prepare("SELECT credits FROM users WHERE id='owner'").first()).toEqual({ credits: 17 })
    const reads = f.statusReads(); await f.send('poll'); expect(f.statusReads()).toBe(reads)
    // 独立旧任务没有submission，不修改已有receipt来伪造迁移。
    await f.env.DB.prepare(`INSERT INTO generations(id,user_id,template_id,duration_id,duration_seconds,credits_cost,upload_id,
      provider,status,attempts,provider_request_id,provider_meta,created_at,updated_at)
      VALUES('old-poll','owner',?,?,5,0,'upload','fal','processing',1,?,?,?,?)`)
      .bind(accepted.template_id, accepted.duration_id, accepted.provider_request_id, accepted.provider_meta, f.now, f.now).run()
    await f.send('poll', 'old-poll')
    expect(f.statusReads()).toBe(reads)
    expect(await f.env.DB.prepare("SELECT status FROM generations WHERE id='old-poll'").first()).toEqual({ status: 'processing' })
    expect(f.posts).toHaveLength(1); expect(f.denied).toEqual([])
  } finally {
    try { await f?.close() } finally {
      const closed = server.listening ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve()
      for (const socket of sockets) socket.destroy()
      await closed
    }
  }
}, 60_000)

for (const provider of ['nanoapi', 'yir'] as const) {
  it(`真实Workers ${provider}首提使用持久single计划、重复消息只恢复轮询`, async () => {
    const f = await setupFalRuntime(false, undefined, provider)
    try {
      await f.send('submit')
      expect(await f.plan()).toMatchObject({ provider, stage: 'single', phase: 'accepted', request_id: 'runtime-paid' })
      expect(await f.row()).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: 'runtime-paid' })
      const initial = await f.plan()
      await f.send('submit'); expect(f.posts).toHaveLength(1); expect(await f.plan()).toEqual(initial)
      await f.send('poll'); expect(f.statusReads()).toBeGreaterThan(0); expect(f.denied).toEqual([])
    } finally { await f.close() }
  })
  it(`真实Workers ${provider}未知首提保持唯一POST并由原创建时间退款`, async () => {
    const f = await setupFalRuntime(true, undefined, provider)
    try {
      await f.send('submit'); expect(await f.plan()).toMatchObject({ phase: 'unknown' })
      await f.send('submit'); expect(f.posts).toHaveLength(1)
      await f.env.DB.prepare("UPDATE generations SET created_at='2000-01-01',updated_at='2000-01-01' WHERE id='generation'").run()
      await f.scheduled()
      await expect.poll(() => f.row(), { timeout: 10_000 }).toMatchObject({ status: 'failed', error_code: 'timeout', refunded: 1 })
      expect(await f.env.DB.prepare("SELECT credits FROM users WHERE id='owner'").first()).toEqual({ credits: 20 })
      await f.send('submit'); expect(f.posts).toHaveLength(1)
    } finally { await f.close() }
  })
}

it('真实Workers冻结scene经Files上传和video完成R2，当前scene移除不重建计划', async () => {
  const movie = Buffer.from('real-workers-yir-movie'), image = Buffer.from('runtime-scene-bytes')
  const server = createServer((request, response) => {
    const bytes = request.url === '/scene.png' ? image : movie
    response.writeHead(200, { 'Content-Type': request.url === '/scene.png' ? 'image/png' : 'video/mp4', 'Content-Length': bytes.length, Connection: 'close' })
    response.end(bytes)
  })
  let f: Awaited<ReturnType<typeof setupFalRuntime>> | undefined
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing scene runtime port')
    f = await setupFalRuntime(false, { url: `http://127.0.0.1:${address.port}/output.mp4` }, 'yir')
    // 从合法prepared开始，真实Worker内当前模板scene为空，不能重新读取它替换冻结阶段。
    const frozen = await createYirProvider(f.env).prepareInitial({ generationId: 'generation',
      style: { ...defaultStyle, scene: { frame: 'scene.png', prompt: 'Frozen runtime scene' } }, durationSeconds: 6,
      imageUrl: 'https://frozen.synthetic/photo', sourceVideoUrl: 'https://frozen.synthetic/template',
      sourceVideoKey: 'templates/frozen', webhookUrl: 'https://frozen.synthetic/callback', meta: {} })
    await createD1GenerationSubmissionStore(f.env.DB).prepare({ generation_id: 'generation', user_id: 'owner', plan_id: 'runtime-scene-plan',
      provider: 'yir', stage: 'scene', schema_version: 1, endpoint: frozen.endpoint, raw_body: frozen.rawBody,
      auth_identity: frozen.authIdentity, idempotency_key: frozen.idempotencyKey, continuation_body: frozen.continuationBody, now: f.now })
    await f.send('submit'); expect(await f.plan()).toMatchObject({ stage: 'scene', phase: 'accepted' })
    await f.send('poll')
    expect(await f.env.DB.prepare("SELECT stage,phase,request_id FROM generation_submissions WHERE stage='video'").first(), JSON.stringify({ calls: f.gatewayCalls, denied: f.denied, errors: f.logs() }))
      .toEqual({ stage: 'video', phase: 'accepted', request_id: 'runtime-paid' })
    expect(f.parts).toEqual([new Uint8Array(image)])
    await f.send('poll')
    expect(await f.row()).toMatchObject({ status: 'succeeded', provider_cost_cents: 0, refunded: 0 })
    const object = await f.env.MEDIA.get('outputs/owner/generation.mp4')
    expect(object && Buffer.from(await object.arrayBuffer())).toEqual(movie)
    expect(f.posts).toHaveLength(2); expect(f.denied).toEqual([])
    expect(f.gatewayCalls.filter(call => call === 'POST /v1/files')).toHaveLength(1)
    await f.send('submit'); await f.send('poll'); expect(f.posts).toHaveLength(2)
  } finally { try { await f?.close() } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}, 60000)
