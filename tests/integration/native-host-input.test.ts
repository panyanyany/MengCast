import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import { join,resolve } from 'node:path'
import type { PoolClient } from 'pg'
import { expect,it } from 'vitest'
import { parseNativeHostInput } from '../../src/runtime/native-host-input'
import { backupPostgres } from '../../src/server/platform/postgres-backup'
import { postPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { createPostgresSessionStore } from '../../src/server/platform/database/postgres-session-store'
import { NativeConfigurationError } from '../../src/runtime/native-config-values'
import { sha256Hex } from '../../src/server/util'
import { createBusinessHarness } from './business-harness'
import { createAccountS3Fixture } from './native-account-s3-fixture'
import { backupConnection,createRestoreHarness } from './postgres-restore-harness'

const source = () => ({ DEPLOY_TARGET: 'vps',APP_ENV: 'development',SITE_URL: 'http://localhost:3000',API_URL: 'http://localhost:3001',
  DATABASE_URL: 'postgres://owner:private@127.0.0.1:55432/database',REDIS_URL: 'redis://127.0.0.1:56379/0',
  R2_ENDPOINT: 'http://127.0.0.1:9000',R2_BUCKET_NAME: 'fixture-bucket',R2_ACCESS_KEY_ID: 'fixture',R2_SECRET_ACCESS_KEY: 'fixture',
  SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',PAYMENT_PROVIDER: 'mock',VIDEO_PROVIDER: 'mock',MODERATION_PROVIDER: 'none' })
const privateInput = (serviceFile = '/private/pg_service.conf') => ({
  runtime: { project: 'host-fixture',listen: { host: '127.0.0.1',port: 4317 },limits: {
    auth: { count: 7,seconds: 17 },upload: { count: 8,seconds: 18 },generation: { count: 9,seconds: 19 },diagnostics: { count: 10,seconds: 21 } } },
  dump: { service: 'backup',serviceFile,schema: 'explicit_schema' },trustedProxyAddresses: ['127.0.0.1','::1'] })
it('显式私有runtime完整复用值域校验；原生service文件与Node Pool连接独立',() => {
  const input = privateInput(), parsed = parseNativeHostInput(source(),JSON.stringify(input))
  expect(parsed.configuration.project).toBe('host-fixture')
  expect(parsed.configuration.listen).toEqual({ host: '127.0.0.1',port: 4317 })
  expect(parsed.configuration.limits).toEqual(input.runtime.limits)
  expect(parsed.dump).toEqual({ connection: { service: 'backup',serviceFile: '/private/pg_service.conf' },schema: 'explicit_schema' })
  expect(parsed.configuration.databaseUrl).toBe(source().DATABASE_URL)
  expect(parsed.trustedProxyAddresses).toEqual(['127.0.0.1','::1'])
  input.runtime.limits.auth.count = 999; input.trustedProxyAddresses.push('192.0.2.1')
  expect(parsed.configuration.limits.auth.count).toBe(7); expect(parsed.trustedProxyAddresses).toHaveLength(2)
  const { trustedProxyAddresses: omitted,...withoutProxy } = privateInput(); expect(omitted).toHaveLength(2)
  expect(parseNativeHostInput(source(),JSON.stringify(withoutProxy)).trustedProxyAddresses).toEqual([])
})
const invalid = [null,[],{}, { ...privateInput(),unexpected: 'no' },
  { ...privateInput(),runtime: { ...privateInput().runtime,project: 'bad project' } },
  { ...privateInput(),runtime: { ...privateInput().runtime,listen: { host: '0.0.0.0',port: 3001 } } },
  { ...privateInput(),runtime: { ...privateInput().runtime,listen: { host: '127.0.0.1',port: 0 } } },
  { ...privateInput(),runtime: { ...privateInput().runtime,limits: {} } },
  { ...privateInput(),runtime: { ...privateInput().runtime,limits: { ...privateInput().runtime.limits,auth: { count: 0,seconds: 1 } } } },
  { ...privateInput(),dump: { service: 'bad\nsecret:private',serviceFile: '/private/config',schema: 'public' } },
  { ...privateInput(),dump: { service: '',serviceFile: '/private/config',schema: 'public' } },
  { ...privateInput(),dump: { service: 'backup',serviceFile: 'relative/config',schema: 'public' } },
  { ...privateInput(),dump: { service: 'backup',serviceFile: '/private/config',schema: '' } },
  { ...privateInput(),trustedProxyAddresses: ['127.0.0.1,192.0.2.1'] }]
for (const [index,input] of invalid.entries()) it(`私有输入非法矩阵${index}在资源建立前明确拒绝且不泄密`,() => {
  let error: unknown
  try { parseNativeHostInput(source(),JSON.stringify(input)) } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(NativeConfigurationError)
  expect(error instanceof Error ? error.message : '').not.toContain('secret:private')
})
it('损坏JSON只报固定host错误，不泄露私有正文',() => {
  expect(() => parseNativeHostInput(source(),'{"password":"do-not-print",')).toThrow('Invalid host: invalid private host input')
})
const quote = (name: string) => `"${name.replaceAll('"','""')}"`
/** 全表真实行快照；restore独立库只允许sessions数据被排除，结构和其它表完整保留。 */
async function snapshot(client: Pick<PoolClient,'query'>,schema: string): Promise<Record<string,Record<string,unknown>[]>> {
  const tables = await client.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename',[schema])
  const rows: Record<string,Record<string,unknown>[]> = {}
  for (const table of tables.rows) rows[table.name] = (await client.query<Record<string,unknown>>(`SELECT * FROM ${quote(schema)}.${quote(table.name)}`))
    .rows.sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return rows
}
/** 测试专属私有service文件；生产不从Node URL猜备份参数。 */
async function serviceFile(extra = 'options=-c statement_timeout=10000') {
  const directory = await mkdtemp(resolve('.tmp/static-frontend-vps-api/pgservice-'))
  const file = join(directory,'pg_service.conf'), connection = backupConnection()
  const fields = { host: connection.host,port: connection.port,dbname: connection.database,user: connection.user,
    password: connection.password,sslmode: connection.sslmode }
  await writeFile(file,'[backup]\n'+Object.entries(fields).filter(([key]) => key !== 'sslmode' || !/^sslmode=/m.test(extra)).map(([key,value]) => `${key}=${value}`).join('\n')+'\n'+extra+'\n',{ mode: 0o600 })
  return { file,close: () => rm(directory,{ recursive: true,force: true }) }
}
it('libpq原生service真实pg_dump16→S3 SDK→独立库restore：完整参数、sessions仅结构、全表与三账一致',async () => {
  const h = await createBusinessHarness('postgres'), service = await serviceFile()
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  let restore: Awaited<ReturnType<typeof createRestoreHarness>> | undefined
  try {
    s3 = await createAccountS3Fixture(); restore = await createRestoreHarness()
    await h.seed({ userId: 'owner',orderId: 'order',generationId: 'generation' })
    await postPostgresLedger(h.pool!,{ userId: 'owner',delta: 20,reason: 'purchase',idempotencyKey: 'dump-url-purchase' })
    await createPostgresSessionStore(h.pool!).create({ id: await sha256Hex('url-session'),userId: 'owner',expiresAt: '2099',createdAt: '2035',ip: null,userAgent: null })
    const input = privateInput(service.file); input.dump.schema = h.schema!
    const parsed = parseNativeHostInput(source(),JSON.stringify(input)), expected = await snapshot(h.pool!,h.schema!)
    expect(expected.sessions).toHaveLength(1)
    const result = await backupPostgres({ pool: h.pool!,storage: s3.storage,...parsed.dump },new Date('2035-06-02'))
    const gzip = s3.objects.get(result.key)!; expect(gzip.length).toBe(result.bytes)
    const db = await restore.restore(gzip)
    expect(await snapshot(db,h.schema!)).toEqual({ ...expected,sessions: [] })
    expect((await db.query(`SELECT credits FROM ${quote(h.schema!)}.users WHERE id='owner'`)).rows).toEqual([{ credits: 20 }])
    expect((await db.query(`SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name='sessions'`,[h.schema])).rows[0].n).toBeGreaterThan(0)
    expect(await snapshot(h.pool!,h.schema!)).toEqual(expected)
    expect(s3.requests.some(row => row.method === 'PUT' && row.key === result.key && row.signed)).toBe(true)
  } finally { try { await restore?.close() } finally { try { await s3?.close() } finally { try { await service.close() } finally { await h.close() } } } }
},30000)
for (const [label,extra] of [['未知参数','unknown_libpq_parameter=do-not-print'],
  ['要求TLS而隔离源库未提供TLS','sslmode=verify-full\nsslrootcert=/private/do-not-print.pem']]) it(`${label}不降级成功dump；真实失败零发布、源表零写且错误不泄密`,async () => {
  const h = await createBusinessHarness('postgres'), service = await serviceFile(extra)
  let s3: Awaited<ReturnType<typeof createAccountS3Fixture>> | undefined
  try {
    s3 = await createAccountS3Fixture(); await h.seed({ userId: 'owner',orderId: 'order',generationId: 'generation' })
    const input = privateInput(service.file); input.dump.schema = h.schema!
    const parsed = parseNativeHostInput(source(),JSON.stringify(input)), before = await snapshot(h.pool!,h.schema!)
    expect(parsed.dump.connection).toEqual({ service: 'backup',serviceFile: service.file })
    let failure: unknown
    try { await backupPostgres({ pool: h.pool!,storage: s3.storage,...parsed.dump }) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(Error); expect(failure instanceof Error ? failure.message : '').toBe('PostgreSQL dump failed')
    expect(failure instanceof Error ? failure.stack : undefined).toBeTruthy()
    expect(JSON.stringify(failure)).not.toContain('do-not-print')
    expect(s3.requests.some(row => row.method === 'PUT')).toBe(false); expect(s3.objects.size).toBe(0)
    expect(await snapshot(h.pool!,h.schema!)).toEqual(before)
    expect((await h.pool!.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
  } finally { try { await s3?.close() } finally { try { await service.close() } finally { await h.close() } } }
},30000)

it('分享编译目录只接受显式绝对路径，非法值不回显私有目录', () => {
  const valid = { ...privateInput(), dynamicDirectory: '/private/release/dist/dynamic-share' }
  expect(parseNativeHostInput(source(), JSON.stringify(valid))).toMatchObject({ dynamicDirectory: valid.dynamicDirectory })
  expect(parseNativeHostInput(source(), JSON.stringify(privateInput()))).not.toHaveProperty('dynamicDirectory')
  for (const dynamicDirectory of ['', 'relative/private-release', 42, null, '/private/secret\0path']) {
    let error: unknown
    try { parseNativeHostInput(source(), JSON.stringify({ ...privateInput(), dynamicDirectory })) } catch (caught) { error = caught }
    expect(error).toBeInstanceOf(NativeConfigurationError)
    expect(String(error)).not.toContain('private-release'); expect(String(error)).not.toContain('/private/secret')
  }
})
