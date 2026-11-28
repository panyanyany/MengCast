import type { PrepareOutput } from '../generations/output-processing'
import type { Pool } from 'pg'
import type { StorageCapability, QueueCapability } from './contracts'
import type { NotificationDependencies } from '../notifications'
import { getVideoProvider } from '../video'
import { finishOwnedMock, pollMockGeneration, type MockGenerationDependencies } from '../generations/mock-generation-service'
import { createPostgresMockGenerationStore } from './database/postgres-mock-generation-store'
import { createPostgresGenerationPollStore } from './database/postgres-generation-poll-store'
import { createPostgresGenerationCompletionStore } from './database/generation-completion-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { nowIso } from '../util'
import { createPostgresMockStartStore } from './database/postgres-mock-start-store'

/** 具体原生mock能力，只组装资源、不打开或关闭宿主连接。 */
export function createPostgresMockJobs(options: {
  prepareOutput?: PrepareOutput
  pool: Pool; storage: StorageCapability; queue: QueueCapability; notifications: NotificationDependencies
}) {
  const deps: MockGenerationDependencies = { arm: createPostgresMockGenerationStore(options.pool),
    poll: createPostgresGenerationPollStore(options.pool), completion: createPostgresGenerationCompletionStore(options.pool),
    failure: createPostgresGenerationFailureStore(options.pool), storage: options.storage, queue: options.queue,
    prepareOutput: options.prepareOutput, notifications: options.notifications,
    // mock不外发；仅供trusted local维护能力，不改变站点生产provider选择。
    provider: getVideoProvider({ APP_ENV: 'development', SITE_URL: 'http://localhost', VIDEO_PROVIDER: 'mock' }), now: nowIso }
  const start = createPostgresMockStartStore(options.pool)
  return { async submit(id: string) {
    await start.startQueued(id, deps.now())
    const row = await deps.poll.read(id)
    // 入队失败后仅恢复已原子保存的mock请求，不重设readyAt或增加attempts。
    if (!row || row.provider !== 'mock' || row.status !== 'processing' || row.attempts !== 1 || row.refunded !== 0
      || row.provider_request_id !== `mock_${id}` || row.removed_at !== null || row.expired_at !== null) return 'ineligible' as const
    await options.queue.enqueue({ kind: 'poll', generationId: id }, 2)
    return 'polled' as const
  },
    poll: (id: string) => pollMockGeneration(deps, id),
    finishOwnedMock: (owner: string, id: string, polls: number) => finishOwnedMock(deps, owner, id, polls) }
}
