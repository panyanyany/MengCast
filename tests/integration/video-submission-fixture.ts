import { expect } from 'vitest'
import type { PoolClient } from 'pg'
import type { VideoStartCommand } from '../../src/server/generations/video-submission-store'
import { createD1VideoSubmissionStore } from '../../src/server/platform/database/d1-video-submission-store'
import { createPostgresVideoSubmissionStore } from '../../src/server/platform/database/postgres-video-submission-store'
import { sceneFileFixture, sceneContinuation } from './scene-file-service-fixture'

export type VideoNative = { d1?: D1Database; pool?: { connect(): Promise<PoolClient> } }
export const videoStore = (h: VideoNative) => h.d1 ? createD1VideoSubmissionStore(h.d1) : createPostgresVideoSubmissionStore(h.pool!)
export const videoStartNow = '2035-06-01T00:00:05.000Z'
/** 只薄装配已真实执行scene/Files的共用fixture，不复制准入SQL或另造旧任务。 */
export async function videoFixture(backend: 'd1' | 'postgres') {
  const f = await sceneFileFixture(backend), store = videoStore(f.h)
  try {
    expect((await f.run()).kind).toBe('ready')
    expect((await store.prepare({ generation_id: 'generation', plan_id: 'video-plan', user_id: 'owner', scene_plan_id: 'plan',
      scene_request_id: 'scene-remote', file_plan_id: 'plan:scene-file', file_id: 'file', auth_identity: f.identity,
      expected_continuation_body: sceneContinuation, actual_scene_cost_cents: 7, now: f.deps.now() })).kind).toBe('prepared')
    const command: VideoStartCommand = { generation_id: 'generation', plan_id: 'video-plan', claim_token: 'video-token', auth_identity: f.identity,
      file_plan_id: 'plan:scene-file', file_id: 'file', remote_status: 'ready', expires_at: f.expiry, checked_at: videoStartNow, now: videoStartNow }
    return { ...f, store, command }
  } catch (error) { await f.close(); throw error }
}
