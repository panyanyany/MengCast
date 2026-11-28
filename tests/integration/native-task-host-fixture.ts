import Redis from 'ioredis'
import { Queue } from 'bullmq'
import { site } from '../../src/config/site'
import { nativeQueueOptions } from '../../src/runtime/native-resources'
import { resourcesFixture } from './native-resources-fixture'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { setupInitialSubmission } from './submission-initial-contract'
import { backupConnection } from './postgres-restore-harness'

/** 真schema、Redis代理与完整S3端点，宿主自行创建连接，fixture不注入成功业务替身。 */
export async function taskHostFixture() {
  const h = await setupInitialSubmission('postgres', false), resources = await resourcesFixture(), s3 = await createAccountS3Fixture()
  const database = new URL(resources.configuration.databaseUrl); database.searchParams.set('options', `-c search_path=${h.schema!}`)
  const configuration = { ...resources.configuration, databaseUrl: database.toString(),
    storage: { ...resources.configuration.storage, endpoint: s3.endpoint, bucket: 'bucket' } }
  const client = new Redis(configuration.redisUrl, { maxRetriesPerRequest: null }), options = nativeQueueOptions(configuration.project)
  const queue = new Queue(options.queueName, { prefix: options.prefix, connection: client })
  const errors: unknown[] = []
  client.on('error', error => errors.push(error)); queue.on('error', error => errors.push(error))
  try {
    const style = site.styles[0], duration = site.durations[0], source = style.sources[duration.id]
    if (!source) throw new Error('Missing host mock source')
    await h.database.execute("UPDATE generations SET provider='mock',template_id=$1,duration_id=$2 WHERE id='generation'", [style.id, duration.id])
    await s3.storage.put(`templates/${source}`, new Response('host mock source').body!, 'video/mp4')
    await queue.waitUntilReady()
    return { h, resources, s3, configuration, queue, errors,
      input: { dump: { connection: backupConnection(), schema: h.schema! }, maintenanceIntervalMs: 60_000,
        failureScanIntervalMs: 60_000, onError(error: unknown) { errors.push(error) } },
      async close() {
        try { await queue.obliterate({ force: true }); await queue.close() }
        finally { client.disconnect(); try { await s3.close(); await resources.close() } finally { await h.close() } }
      } }
  } catch (error) {
    try { await queue.close() } finally { client.disconnect(); await s3.close(); await resources.close(); await h.close() }
    throw error
  }
}
