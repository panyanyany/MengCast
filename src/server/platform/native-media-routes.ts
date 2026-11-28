import { createVerifyRoutes } from '../routes/verify'
import { createVerifyQuery } from './database/verify-store'
import { createHandoffRoutes } from '../handoff'
import { createHandoffStore } from './database/handoff-store'
import { createPostgresDatabase } from './database/postgres'
import { Hono } from 'hono'
import type { Pool } from 'pg'
import { createUploadRoutes, createGenerationRequestRoutes } from '../routes/generation-create'
import { createGenerationRoutes } from '../routes/generations'
import { createMediaRoutes } from '../routes/media'
import { createGeneration } from '../generation-create'
import { createPostgresUploadWriteStore } from './database/postgres-upload-write-store'
import { createPostgresGenerationCreatePreflightStore } from './database/postgres-generation-create-preflight-store'
import { createPostgresGenerationCreateStore } from './database/postgres-generation-create-store'
import { createPostgresGenerationFailureStore } from './database/postgres-generation-failure-store'
import { createPostgresGenerationAccessStore } from './database/generation-access-store'
import { createRedisRateLimit } from './redis-rate-limit'
import type { ApiRedis } from './redis-api'
import type { QueueCapability } from './contracts'
import type { HttpStorageCapability } from './storage'
import type { RuntimeSettings } from '../settings-schema'
import { getModerationProvider, type ModerationConfiguration } from '../moderation'
import { activeVideoProviderId, type VideoConfiguration } from '../video'
import { notifyGenerationFinished, type NotificationDependencies } from '../notifications'
import { serveStoredObject } from '../media'
import { verifyUploadSignature, type MediaSigningConfiguration } from '../media-signatures'
import { findSharedGeneration } from '../shares'
import type { HttpAppContext as AppContext } from '../http-context'
import { ApiError } from '../util'

/** 只组合已迁原生服务；先预约后PUT、扣费/补偿、分享资格由原领域能力维护。 */
export function createNativeMediaRoutes(resources: { pool: Pool; redis: ApiRedis; queue: QueueCapability;
  storage: HttpStorageCapability }, services: { loadSettings(): Promise<RuntimeSettings> }, notifications: NotificationDependencies, configuration: {
    trustedClientIp(request: Request): string | null
    project: string; moderation: ModerationConfiguration; video: VideoConfiguration; signing: MediaSigningConfiguration
    uploadLimit: { count: number; seconds: number }; generationLimit: { count: number; seconds: number }
  }) {
  const upload = createRedisRateLimit(resources.redis, configuration.project, 'upload', configuration.uploadLimit.count, configuration.uploadLimit.seconds)
  const generation = createRedisRateLimit(resources.redis, configuration.project, 'generate', configuration.generationLimit.count, configuration.generationLimit.seconds)
  const limit = async (policy: typeof upload, key: string) => { if (!(await policy.limit(key)).success) throw new ApiError(429, 'rate_limited') }
  const checkImage = (input: Parameters<ReturnType<typeof getModerationProvider>['checkImage']>[0]) => getModerationProvider(configuration.moderation).checkImage(input)
  const put = (key: string, bytes: Uint8Array, contentType: string) => resources.storage.put(key, new Blob([new Uint8Array(bytes)]).stream(), contentType)
  const store = createPostgresGenerationAccessStore(resources.pool)
  const share = { store, checkImage, poster: { put: (key: string, bytes: Uint8Array) => put(key, bytes, 'image/jpeg'), delete: (key: string) => resources.storage.delete(key) } }
  const failure = { store: createPostgresGenerationFailureStore(resources.pool), notifyFinished: (id: string) => notifyGenerationFinished(notifications, id) }
  const generationCreate = new Hono<AppContext>()
  generationCreate.route('/', createUploadRoutes<AppContext>({ store: createPostgresUploadWriteStore(resources.pool),
    limit: id => limit(upload, id), checkImage, objects: { put, delete: key => resources.storage.delete(key) } }))
  generationCreate.route('/', createGenerationRequestRoutes<AppContext>({ preflight: createPostgresGenerationCreatePreflightStore(resources.pool),
    loadSettings: services.loadSettings, limit: id => limit(generation, id), providerId: () => activeVideoProviderId(configuration.video),
    create: input => createGeneration({ store: createPostgresGenerationCreateStore(resources.pool), failure,
      enqueueSubmit: id => resources.queue.enqueue({ kind: 'submit', generationId: id }) }, input) }))
  generationCreate.route('/', createHandoffRoutes<AppContext>({ store: createHandoffStore(createPostgresDatabase(resources.pool), 'postgres'),
    objects: resources.storage, limit: request => limit(upload, `handoff:${configuration.trustedClientIp(request) ?? 'unknown'}`) }))
  generationCreate.route('/', createVerifyRoutes<AppContext>({ find: createVerifyQuery(createPostgresDatabase(resources.pool), 'postgres'),
    limit: request => limit(upload, `verify:${configuration.trustedClientIp(request) ?? 'unknown'}`) }))
  return { generationCreate,
    generations: createGenerationRoutes<AppContext>({ ...share,
      serveObject: (key, request, options) => serveStoredObject(resources.storage, key, request, options),
      deleteObjects: async keys => { for (const key of keys) await resources.storage.delete(key) }, limitPosterUpload: id => limit(upload, id) }),
    media: createMediaRoutes<AppContext>({ store, findShared: id => findSharedGeneration(share, id),
      verifyUpload: (id, exp, sig) => verifyUploadSignature(configuration.signing, id, exp, sig),
      serveObject: (key, request, options) => serveStoredObject(resources.storage, key, request, options) }),
  }
}
