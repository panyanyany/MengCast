import { readFile, readdir, mkdtemp, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { seedNativeDevelopment } from '../../src/runtime/native-development-seed'
import { taskHostFixture } from './native-task-host-fixture'

// 独立产物也必须实际运行，不能用源模块测试替代CLI验证。
beforeAll(async () => {
  await promisify(execFile)('pnpm', ['exec', 'vite', 'build', '--config', 'vite.seed.config.ts'], { timeout: 60_000 })
}, 65_000)

it('原生初始化可重复，真实模板字节和账务保持一致，生产及未知schema拒绝', async () => {
  const f = await taskHostFixture()
  const freshSchema = `seed_${crypto.randomUUID().replaceAll('-', '')}`
  try {
    await f.h.database.execute(`CREATE SCHEMA ${freshSchema}`)
    const fresh = await seedNativeDevelopment(f.configuration, freshSchema)
    expect(fresh.applied.length).toBeGreaterThan(0)
    expect(await f.h.database.query(`SELECT id FROM ${freshSchema}.users`)).toEqual([])
    const before = await f.h.database.query('SELECT id,credits FROM users ORDER BY id')
    const first = await seedNativeDevelopment(f.configuration, f.h.schema!)
    expect(first.uploaded).toBeGreaterThan(0)
    const second = await seedNativeDevelopment(f.configuration, f.h.schema!)
    expect(second.applied).toEqual([]); expect(second.uploaded).toBe(first.uploaded)
    expect(await f.h.database.query('SELECT id,credits FROM users ORDER BY id')).toEqual(before)
    const c = f.configuration, root = await mkdtemp(resolve('.tmp/static-frontend-vps-api/native-seed-'))
    const host = resolve(root, 'host.json')
    await writeFile(host, JSON.stringify({ runtime: { project: c.project, listen: c.listen, limits: c.limits },
      dump: { service: 'backup', serviceFile: resolve(root, 'pg_service.conf'), schema: f.h.schema! } }), { mode: 0o600 })
    const { stdout } = await promisify(execFile)(process.execPath, [resolve('dist/native-seed/main.mjs'), host], {
      timeout: 30_000, env: { PATH: process.env.PATH, DEPLOY_TARGET: 'vps', APP_ENV: 'development',
        SITE_URL: c.public.siteUrl, API_URL: c.public.apiUrl, DATABASE_URL: c.databaseUrl, REDIS_URL: c.redisUrl,
        R2_ENDPOINT: c.storage.endpoint, R2_BUCKET_NAME: c.storage.bucket, R2_ACCESS_KEY_ID: c.storage.accessKeyId,
        R2_SECRET_ACCESS_KEY: c.storage.secretAccessKey, SESSION_SECRET: c.session.secret,
        PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none',
      } as unknown as NodeJS.ProcessEnv,
    })
    expect(stdout).toContain('Native development seed complete')
    expect(stdout).not.toContain(c.storage.secretAccessKey)
    for (const name of await readdir('seed/templates')) {
      if (!/\.(mp4|jpg)$/.test(name)) continue
      expect(Buffer.from(f.s3.objects.get(`templates/${name}`)!)).toEqual(await readFile(resolve('seed/templates', name)))
    }
    await expect(seedNativeDevelopment({ ...f.configuration, production: true }, f.h.schema!)).rejects.toThrow('forbidden')
    await expect(seedNativeDevelopment(f.configuration, 'missing_schema_for_seed')).rejects.toThrow('does not exist')
    f.s3.failMethod('PUT')
    await expect(seedNativeDevelopment(f.configuration, f.h.schema!)).rejects.toMatchObject({ name: 'ServiceUnavailable' })
  } finally {
    try { await f.h.database.execute(`DROP SCHEMA IF EXISTS ${freshSchema} CASCADE`) }
    finally { await f.close() }
  }
})
