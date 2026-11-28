import { describe, expect, it } from 'vitest'
import { coordinatorFixture } from './yir-scene-coordinator-fixture'
import { sceneContinuation } from './scene-file-service-fixture'

for (const backend of ['d1','postgres'] as const) describe(`${backend} Yir scene具体协调`, () => {
  it('actual scene成本0经真实纯查询/下载/Files/prepare/start/receipt成为不可变video责任', async () => {
    const f = await coordinatorFixture(backend)
    try {
      f.amount(0); const before = await f.snapshot()
      expect(await f.run()).toBe('polled')
      const video = await f.deps.video.store.readVideo('generation')
      expect(video).toMatchObject({ phase: 'accepted', scene_cost_cents: 0, request_id: 'video-remote' })
      expect(video?.raw_body).toContain('"file_id":"file"')
      expect(f.calls.filter(call => call.startsWith('POST'))).toEqual(['POST /v1/videos/generations'])
      expect(f.calls.filter(call => call === 'GET /scene')).toHaveLength(1)
      const after = await f.snapshot()
      expect(after.users).toEqual(before.users); expect(after.credit_ledger).toEqual(before.credit_ledger)
      expect(after.credit_grants).toEqual(before.credit_grants); expect(after.credit_allocations).toEqual(before.credit_allocations)
      const calls = [...f.calls], files = f.captured.length
      expect(await f.run()).toBe('polled'); expect(f.calls).toEqual(calls); expect(f.captured).toHaveLength(files)
      expect(await f.snapshot()).toEqual(after)
    } finally { await f.close() }
  })
  it('已有prepared/inflight计划优先恢复，不重新查scene或重选成本', async () => {
    for (const phase of ['prepared','inflight'] as const) {
      const f = await coordinatorFixture(backend)
      try {
        const files = await f.filesRun(); expect(files.kind).toBe('ready')
        expect((await f.deps.video.store.prepare({ generation_id: 'generation', plan_id: 'plan:video', user_id: 'owner',
          scene_plan_id: 'plan', scene_request_id: 'scene-remote', file_plan_id: 'plan:scene-file', file_id: 'file',
          auth_identity: f.identity, expected_continuation_body: sceneContinuation, actual_scene_cost_cents: 7, now: f.deps.now() })).kind).toBe('prepared')
        if (phase === 'inflight') expect((await f.deps.video.store.startPrepared({ generation_id: 'generation', plan_id: 'plan:video',
          claim_token: 'old-token', auth_identity: f.identity, file_plan_id: 'plan:scene-file', file_id: 'file', remote_status: 'ready',
          expires_at: f.expiry, checked_at: f.deps.now(), now: f.deps.now() })).kind).toBe('started')
        const count = f.captured.length; f.state('unknown'); f.amount(99)
        expect(await f.run()).toBe(phase === 'prepared' ? 'polled' : 'pending')
        expect(f.calls).toEqual(phase === 'prepared' ? ['POST /v1/videos/generations'] : [])
        if (phase === 'inflight') expect(f.captured).toHaveLength(count)
        expect(await f.deps.video.store.readVideo('generation')).toMatchObject({ scene_cost_cents: 7 })
      } finally { await f.close() }
    }
  })
  it('scene pending只touch并20秒排poll；未知状态协议错不降pending或付费', async () => {
    const f = await coordinatorFixture(backend)
    try {
      f.state('running'); expect(await f.run()).toBe('pending'); expect(f.queued).toEqual([20])
      expect(f.captured).toHaveLength(0); expect(await f.deps.video.store.readVideo('generation')).toBeNull()
      f.state('unknown'); const before = await f.snapshot()
      await expect(f.run()).rejects.toThrow('Invalid Yir scene protocol'); expect(await f.snapshot()).toEqual(before)
      expect(f.queued).toEqual([20]); expect(f.calls.every(call => call.startsWith('GET'))).toBe(true)
    } finally { await f.close() }
  })
  it('Files unknown无ID零sceneHTTP、不重注册；45分钟仍按原created终局', async () => {
    const f = await coordinatorFixture(backend)
    try {
      f.dropRegister(); await expect(f.filesRun()).rejects.toBeInstanceOf(Error)
      expect(await f.deps.store.read('generation')).toMatchObject({ phase: 'unknown', file_id: null })
      const count = f.captured.length
      expect(await f.run()).toBe('pending'); expect(f.calls).toHaveLength(0); expect(f.captured).toHaveLength(count)
      f.now('2035-06-01T00:46:00.000Z'); expect(await f.run()).toBe('failed')
      expect((await f.snapshot()).generations[0]).toMatchObject({ status: 'failed', error_code: 'timeout', refunded: 1 })
      expect(f.calls).toHaveLength(0); expect(f.captured).toHaveLength(count)
    } finally { await f.close() }
  })
  it('video unknown/inflight恢复不重新查询scene或Files、不再次POST', async () => {
    const f = await coordinatorFixture(backend)
    try {
      f.dropVideo(); await expect(f.run()).rejects.toBeInstanceOf(Error)
      expect(await f.deps.video.store.readVideo('generation')).toMatchObject({ phase: 'unknown', request_id: null })
      const calls = [...f.calls], files = f.captured.length, before = await f.snapshot()
      expect(await f.run()).toBe('pending'); expect(f.calls).toEqual(calls); expect(f.captured).toHaveLength(files)
      expect(await f.snapshot()).toEqual({ ...before, generations: before.generations.map(row => row.id === 'generation'
        ? { ...row, updated_at: f.deps.now() } : row) })
      expect(f.queued).toEqual([20])
    } finally { await f.close() }
  })
  it('实际scene成本未知只用原continuation冻结fallback，两者都缺明确诊断零videoPOST', async () => {
    for (const fallback of [true,false]) {
      const f = await coordinatorFixture(backend)
      try {
        f.amount(null)
        // 仅安排可信历史fixture；不是宣称通过SQL更新运行中不可变计划的生产入口。
        if (fallback) await f.h.database.execute(`UPDATE generation_submissions SET continuation_body=${backend === 'postgres' ? '$1' : '?'} WHERE stage='scene'`,
          [JSON.stringify({ ...JSON.parse(sceneContinuation), costs: { sceneCents: 9, videoCents: 11 } })])
        if (fallback) {
          expect(await f.run()).toBe('polled'); expect(await f.deps.video.store.readVideo('generation')).toMatchObject({ scene_cost_cents: 9 })
        } else {
          await expect(f.run()).rejects.toThrow('Frozen Yir scene cost is unavailable')
          expect(await f.deps.video.store.readVideo('generation')).toBeNull(); expect(f.calls.filter(call => call.startsWith('POST'))).toEqual([])
        }
      } finally { await f.close() }
    }
  })
  it('scene明确失败按scene request退一次；不触Files/video，重复不再改十九表', async () => {
    const f = await coordinatorFixture(backend)
    try {
      f.state('failed'); expect(await f.run()).toBe('failed')
      const before = await f.snapshot(); expect(before.generations[0]).toMatchObject({ status: 'failed', refunded: 1 })
      expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before)
      expect(f.calls).toEqual(['GET /v1/jobs/scene-remote/status?wait=0']); expect(f.captured).toHaveLength(0)
    } finally { await f.close() }
  })
})
