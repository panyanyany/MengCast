import { createS3OutputStorage } from '../server/platform/s3-output-storage'
import type { Pool } from 'pg'
import { DiagnosticPostgresPool } from '../server/platform/database/postgres-pool'
import { createPostgresDatabase } from '../server/platform/database/postgres'
import { postgresErrorLogValue } from '../server/postgres-diagnostics'
import { S3Client } from '@aws-sdk/client-s3'
import type { NativeConfiguration } from './native-config'
import { createApiRedis, type ApiRedis } from '../server/platform/redis-api'
import { createS3Storage } from '../server/platform/s3-storage'
import { createBullMqQueue } from '../server/platform/bullmq-queue'

/** API与任务宿主必须共用运输命名空间；财务幂等不由队列ID表达。 */
export function nativeQueueOptions(project: string) {
  return { queueName: 'video', prefix: `video-${project}` }
}
/** 只拥有实际连接，不启动消费者、扫描器或HTTP监听。 */
export async function openNativeResources(configuration: Readonly<NativeConfiguration>, options: { signal?: AbortSignal; onPoolError?(error: Error): void } = {}) {
  let pool: Pool | undefined, redis: ApiRedis | undefined, client: S3Client | undefined
  let closing: Promise<void> | undefined
  const close = () => {
    if (!closing) {
      // 一个关闭失败也要执行其他资源关闭，等待所有异步清理结束。
      closing = Promise.allSettled([
        Promise.resolve().then(() => pool?.end()),
        Promise.resolve().then(() => redis?.close()),
        Promise.resolve().then(() => client?.destroy()),
      ]).then(results => {
        const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
        if (errors.length === 1) throw errors[0]
        if (errors.length) throw new AggregateError(errors, 'Native resources cleanup failed')
      })
    }
    return closing
  }
  try {
    options.signal?.throwIfAborted()
    pool = new DiagnosticPostgresPool({ connectionString: configuration.databaseUrl, connectionTimeoutMillis: 1000, query_timeout: 3000,
      application_name: configuration.project })
    // 宿主在首个连接与探针之前接管idle错误，避免EventEmitter无人处理。
    if (options.onPoolError) pool.on('error',options.onPoolError)
    redis = createApiRedis(configuration.redisUrl)
    client = new S3Client({ endpoint: configuration.storage.endpoint, region: configuration.storage.region,
      credentials: { accessKeyId: configuration.storage.accessKeyId, secretAccessKey: configuration.storage.secretAccessKey },
      forcePathStyle: true, maxAttempts: 1,
      // 保留未知长度流和R2兼容性；仅执行协议要求的校验和，不让SDK暗加需长度的编码。
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: { connectionTimeout: 1000, requestTimeout: 3000, socketTimeout: 3000, throwOnRequestTimeout: true } })
    const storage = createS3Storage(client, configuration.storage.bucket)
    // 失败也要等尚在探测的依赖settle，不能提前destroy活跃探针。
    const results = await Promise.allSettled([createPostgresDatabase(pool).execute('SELECT 1'), redis.run(connection => connection.ping()),
      storage.list({ prefix: 'uploads/', limit: 90 })])
    const failed = results.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') {
      for (const result of results) if (result.status === 'rejected' && result !== failed) console.error('Native dependency probe also failed', postgresErrorLogValue(result.reason))
      throw failed.reason
    }
    options.signal?.throwIfAborted()
    return { pool, redis, storage, outputStorage: createS3OutputStorage(client, configuration.storage.bucket), queue: createBullMqQueue(redis, nativeQueueOptions(configuration.project)), close }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      // 不记录配置或用次生清理错误覆盖启动主错误的对象与stack。
      console.error('Native resources cleanup failed after startup failure', cleanupError)
    }
    throw error
  }
}
