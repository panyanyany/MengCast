import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { createD1MockGenerationStore } from '../../src/server/platform/database/d1-mock-generation-store'
import { createPostgresMockGenerationStore } from '../../src/server/platform/database/postgres-mock-generation-store'
import { createD1GenerationPollStore } from '../../src/server/platform/database/d1-generation-poll-store'
import { createPostgresGenerationPollStore } from '../../src/server/platform/database/postgres-generation-poll-store'
import { createD1GenerationCompletionStore, createPostgresGenerationCompletionStore } from '../../src/server/platform/database/generation-completion-store'
import { createD1GenerationFailureStore } from '../../src/server/platform/database/d1-generation-failure-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createD1NotificationQueryStore, createPostgresNotificationQueryStore } from '../../src/server/platform/database/notification-query-store'
import { createD1EmailOutboxStore, createPostgresEmailOutboxStore } from '../../src/server/platform/database/email-outbox-store'
import { getVideoProvider } from '../../src/server/video'
import { pollMockGeneration, finishOwnedMock, type MockGenerationDependencies } from '../../src/server/generations/mock-generation-service'

/** 双库真实扣费/完成/退款/通知；本叶对象是受控流能力，不冒S3SDK证据。 */
export async function setupMockGeneration(backend: 'd1' | 'postgres') {
  const h = await setupInitialSubmission(backend, false)
  try {
    await h.database.execute(`UPDATE generations SET provider='mock',status='processing',attempts=1,
      provider_request_id='mock_generation',provider_meta=${h.d1 ? '?' : '$1'} WHERE id='generation'`,
    [JSON.stringify({ mockOutcome: 'hang', readyAt: 0, sourceKey: 'templates/source.mp4', kept: '中文' })])
    const bytes = new TextEncoder().encode('actual template'), objects = new Map([['templates/source.mp4', bytes]])
    const deleted: string[] = [], queued: { generationId: string; delay: number | undefined }[] = []
    let clock = '2035-06-01T00:01:00.000Z', polls = 0, puts = 0, storageFailure: { phase: 'get' | 'put'; error: Error } | undefined
    let putHook: (() => Promise<void>) | undefined, statusHook: (() => Promise<void>) | undefined
    const actual = getVideoProvider({ APP_ENV: 'development', SITE_URL: 'https://fixture.invalid', VIDEO_PROVIDER: 'mock' })
    const deps: MockGenerationDependencies = {
      arm: h.d1 ? createD1MockGenerationStore(h.d1) : createPostgresMockGenerationStore(h.pool!),
      poll: h.d1 ? createD1GenerationPollStore(h.d1) : createPostgresGenerationPollStore(h.pool!),
      completion: h.d1 ? createD1GenerationCompletionStore(h.d1) : createPostgresGenerationCompletionStore(h.pool!),
      failure: h.d1 ? createD1GenerationFailureStore(h.d1) : createPostgresGenerationFailureStore(h.pool!),
      provider: { id: actual.id, costCents: actual.costCents, async status(id, meta) { polls++; const status = await actual.status(id, meta); await statusHook?.(); return status } },
      storage: {
        async get(key) {
          if (storageFailure?.phase === 'get') throw storageFailure.error
          const value = objects.get(key)
          return value ? { body: new Response(value).body!, size: value.byteLength, contentType: 'video/mp4' } : null
        },
        async put(key, body, type) {
          if (storageFailure?.phase === 'put') throw storageFailure.error
          if (type !== 'video/mp4') throw new Error('Wrong output type')
          const value = new Uint8Array(await new Response(body).arrayBuffer())
          puts++; await putHook?.(); objects.set(key, value)
        },
        async delete(key) { deleted.push(key); objects.delete(key) },
      },
      queue: { async enqueue(message, delay) { queued.push({ generationId: message.generationId, delay }) } },
      notifications: { query: h.d1 ? createD1NotificationQueryStore(h.d1) : createPostgresNotificationQueryStore(h.pool!),
        email: { store: h.d1 ? createD1EmailOutboxStore(h.d1) : createPostgresEmailOutboxStore(h.pool!), config: () => null },
        adminEmails: () => [], chat: async () => {} }, now: () => clock,
    }
    return { h, deps, objects, bytes, deleted, queued, close: h.close, pollCount: () => polls, putCount: () => puts,
      now(value: string) { clock = value }, onPut(hook: () => Promise<void>) { putHook = hook }, onStatus(hook: () => Promise<void>) { statusHook = hook },
      failStorage(phase: 'get' | 'put', error: Error) { storageFailure = { phase, error } },
      run: () => pollMockGeneration(deps, 'generation'), finish: (count: number) => finishOwnedMock(deps, 'owner', 'generation', count),
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> { const state: Record<string, Record<string, unknown>[]> = { ...await recoveryStoreSnapshot(h),
        generation_submissions: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
        generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') };
        return { ...state, generations: state.generations.map(row => { let meta = row.provider_meta;
          if (typeof meta === 'string') { try { meta = JSON.parse(meta) } catch { /* 保损坏原文诊断。 */ } }
          return { ...row, provider_meta: meta } }) } },
    }
  } catch (error) { await h.close(); throw error }
}
