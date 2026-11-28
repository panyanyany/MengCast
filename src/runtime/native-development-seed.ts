import { readdir, readFile } from 'node:fs/promises'
import { resolve, extname } from 'node:path'
import { Client } from 'pg'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { migratePostgres } from '../../scripts/migrate-postgres.ts'
import type { NativeConfiguration } from './native-config'

/** 开发初始化只迁移指定schema并覆盖模板源对象，不创建或重置用户、订单和余额。 */
export async function seedNativeDevelopment(configuration: Readonly<NativeConfiguration>, schema: string, root = process.cwd()) {
  if (configuration.production) throw new Error('Native development seed forbidden in production')
  if (!schema || schema.includes('\0')) throw new Error('Missing development schema')
  const database = new Client({ connectionString: configuration.databaseUrl, connectionTimeoutMillis: 1000, query_timeout: 30_000 })
  const storage = new S3Client({ endpoint: configuration.storage.endpoint, region: configuration.storage.region,
    credentials: { accessKeyId: configuration.storage.accessKeyId, secretAccessKey: configuration.storage.secretAccessKey },
    forcePathStyle: true, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 1000, requestTimeout: 30_000, socketTimeout: 30_000, throwOnRequestTimeout: true } })
  let failed = false
  try {
    await database.connect()
    // schema来自私有宿主文件；使用参数与标识符引号，绝不回退到public或自动创建错误目标。
    await database.query("SELECT set_config('search_path', $1, false)", [`"${schema.replaceAll('"', '""')}"`])
    const { rows } = await database.query('SELECT current_schema() AS schema')
    if (rows[0]?.schema !== schema) throw new Error('Development schema does not exist')
    const applied = await migratePostgres(database, resolve(root, 'migrations/postgres'))
    let uploaded = 0
    const directory = resolve(root, 'seed/templates')
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const contentType = ({ '.mp4': 'video/mp4', '.jpg': 'image/jpeg' } as Record<string, string>)[extname(entry.name)]
      if (!entry.isFile() || !contentType) continue
      // Buffer提供已知长度，避免SDK对未知长度流编码造成R2不兼容。
      await storage.send(new PutObjectCommand({ Bucket: configuration.storage.bucket, Key: `templates/${entry.name}`,
        Body: await readFile(resolve(directory, entry.name)), ContentType: contentType }))
      uploaded++
    }
    return { applied, uploaded }
  } catch (error) { failed = true; throw error }
  finally {
    storage.destroy()
    await database.end().catch(error => {
      if (!failed) throw error
      console.error('Native seed database cleanup failed')
    })
  }
}
