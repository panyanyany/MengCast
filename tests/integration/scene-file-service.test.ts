import { expect, it } from 'vitest'
import { runSceneFile } from '../../src/server/generations/scene-file-service'
import { createD1SceneFileStore } from '../../src/server/platform/database/d1-scene-file-store'
import { createPostgresSceneFileStore } from '../../src/server/platform/database/postgres-scene-file-store'
import { sceneFileFixture, sceneHash, sceneBytes } from './scene-file-service-fixture'

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}实际注册唯一claim赢家，inflight重投零POST；完整HTTP到ready只新增Files行不改三账`, async () => {
    const f = await sceneFileFixture(backend)
    let entered = false, release!: () => void, settled: Promise<unknown> | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    try {
      const before = await f.snapshot()
      f.onRegister(async () => { entered = true; await gate })
      const first = f.run(); settled = first.then(value => ({ value }), error => ({ error }))
      await expect.poll(() => entered, { timeout: 2_000 }).toBe(true)
      expect(await f.run()).toEqual({ kind: 'pending' })
      release()
      const expected = { generation_id: 'generation', file_plan_id: 'plan:scene-file', user_id: 'owner', scene_plan_id: 'plan',
        scene_request_id: 'scene-remote', auth_identity: f.identity, files_key: 'generation:scene-file', file_name: 'scene-generation.png',
        media_type: 'image/png', byte_length: 7, sha256: sceneHash,
        raw_body: '{"files":[{"name":"scene-generation.png","media_type":"image/png","size":7}]}', phase: 'ready',
        claim_token: 'files-token-1', file_id: 'file', remote_expires_at: '2035-06-01T00:10:00.000Z',
        ready_checked_at: '2035-06-01T00:00:04.000Z', video_plan_id: null, retired_at: null,
        created_at: '2035-06-01T00:00:04.000Z', updated_at: '2035-06-01T00:00:04.000Z' }
      expect(await first).toEqual({ kind: 'ready', row: expected })
      expect(await f.snapshot()).toEqual({ ...before, generation_scene_files: [expected] })
      expect(f.captured.map(call => [call.method, call.path])).toEqual([['GET', '/scene'], ['POST', '/v1/files'],
        ['GET', '/v1/files/file'], ['PUT', '/part-old?signature=synthetic'], ['POST', '/v1/files/file/complete'], ['GET', '/v1/files/file']])
      expect(f.captured[1]).toMatchObject({ key: 'generation:scene-file' })
      expect(f.captured[1]!.body.toString()).toBe(expected.raw_body)
      expect(f.captured[3]).toMatchObject({ auth: undefined, key: undefined, type: 'image/png', body: Buffer.from(sceneBytes) })
      expect(f.captured[4]!.body.toString()).toBe('{}')
    } finally { release(); await settled; await f.close() }
  })
  it(`${backend}注册真实断连保unknown与原Error/stack，重建服务仍不POST且不退款`, async () => {
    const f = await sceneFileFixture(backend)
    try {
      const before = await f.snapshot(); f.dropRegister()
      const error: unknown = await f.run().catch(failure => failure)
      expect(error).toBe(f.error()); expect(f.stack()).toBeTruthy(); expect(error instanceof Error ? error.stack : undefined).toBe(f.stack())
      const unknown = await f.snapshot()
      expect(unknown.generation_scene_files).toHaveLength(1)
      expect(unknown.generation_scene_files[0]).toMatchObject({ phase: 'unknown', file_id: null, claim_token: 'files-token-1' })
      expect({ ...unknown, generation_scene_files: [] }).toEqual(before)
      expect(await runSceneFile({ ...f.deps, store: backend === 'd1' ? createD1SceneFileStore(f.h.d1!) : createPostgresSceneFileStore(f.h.pool!) }, 'generation')).toEqual({ kind: 'pending' })
      expect(await f.snapshot()).toEqual(unknown)
      expect(f.captured.map(call => call.method)).toEqual(['GET', 'POST'])
    } finally { await f.close() }
  })
  it(`${backend}known ID先持久receipt，PUT故障后重建只GET新parts与同bytes，无第二次register`, async () => {
    const f = await sceneFileFixture(backend)
    try {
      const before = await f.snapshot(); f.failPut(true)
      await expect(f.run()).rejects.toMatchObject({ code: 'yir_files_put_503' })
      const registered = await f.snapshot()
      expect(registered.generation_scene_files[0]).toMatchObject({ phase: 'registered', file_id: 'file', sha256: sceneHash })
      expect({ ...registered, generation_scene_files: [] }).toEqual(before)
      f.failPut(false); f.newPart()
      expect((await runSceneFile({ ...f.deps, store: backend === 'd1' ? createD1SceneFileStore(f.h.d1!) : createPostgresSceneFileStore(f.h.pool!) }, 'generation')).kind).toBe('ready')
      const after = await f.snapshot(); expect({ ...after, generation_scene_files: [] }).toEqual(before)
      expect(f.captured.filter(call => call.method === 'POST' && call.path === '/v1/files')).toHaveLength(1)
      expect(f.captured.filter(call => call.method === 'PUT').map(call => call.path)).toEqual(['/part-old?signature=synthetic', '/part-new?signature=synthetic'])
      for (const put of f.captured.filter(call => call.method === 'PUT')) expect(put).toMatchObject({ auth: undefined, key: undefined, body: Buffer.from(sceneBytes) })
    } finally { await f.close() }
  })
  for (const boundary of ['get', 'put'] as const) it(`${backend}实际${boundary}后移除，下一外发前持久资格拒绝，不退款或伪ready`, async () => {
    const f = await sceneFileFixture(backend)
    try {
      let afterRemoval: Awaited<ReturnType<typeof f.snapshot>> | undefined
      const remove = async () => {
        await f.h.database.execute("UPDATE generations SET removed_at='removed-between-http' WHERE id='generation'")
        afterRemoval = await f.snapshot()
      }
      if (boundary === 'get') f.onGet(remove)
      else f.onPut(remove)
      expect(await f.run()).toEqual({ kind: 'ineligible' })
      expect(afterRemoval).toBeDefined()
      expect(await f.snapshot()).toEqual(afterRemoval)
      expect(f.captured.filter(call => call.method === 'PUT')).toHaveLength(boundary === 'get' ? 0 : 1)
      expect(f.captured.filter(call => call.path.endsWith('/complete'))).toHaveLength(0)
      expect(afterRemoval?.generation_scene_files[0]).toMatchObject({ phase: 'registered', file_id: 'file', ready_checked_at: null })
    } finally { await f.close() }
  })

}
