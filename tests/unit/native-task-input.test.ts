import { expect, it } from 'vitest'
import { parseNativeTaskInput } from '../../src/runtime/native-task-input'

const source = { DEPLOY_TARGET: 'vps', APP_ENV: 'development', SITE_URL: 'http://localhost:3000', API_URL: 'http://localhost:3001',
  DATABASE_URL: 'postgresql://synthetic:synthetic@localhost/app', REDIS_URL: 'redis://localhost:6379', R2_ENDPOINT: 'http://localhost:9000',
  R2_BUCKET_NAME: 'bucket', R2_ACCESS_KEY_ID: 'synthetic', R2_SECRET_ACCESS_KEY: 'synthetic',
  SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef', PAYMENT_PROVIDER: 'mock', VIDEO_PROVIDER: 'mock', MODERATION_PROVIDER: 'none' }
const host = { runtime: { project: 'synthetic', listen: { host: '127.0.0.1', port: 3001 },
  limits: { auth: { count: 10, seconds: 60 }, upload: { count: 10, seconds: 60 }, generation: { count: 10, seconds: 60 }, diagnostics: { count: 10, seconds: 60 } } },
  dump: { service: 'backup', serviceFile: '/tmp/synthetic-service.conf', schema: 'app' },
  task: { maintenanceIntervalMs: 1000, failureScanIntervalMs: 5000 } }

it('私有显式周期保值，公共配置仍由现host parser解析', () => {
  const parsed = parseNativeTaskInput(source, JSON.stringify(host))
  expect(parsed.task).toEqual(host.task); expect(parsed.configuration.project).toBe('synthetic')
  expect(parsed.configuration.listen).toEqual({ host: '127.0.0.1', port: 3001 })
  expect(parsed.dump.connection).toEqual({ service: 'backup', serviceFile: '/tmp/synthetic-service.conf' })
})
it('缺失、非整数和越界周期明确报错，不隐式补默认值', () => {
  for (const value of [undefined, null, [], {}, { maintenanceIntervalMs: 1 }, { ...host.task, maintenanceIntervalMs: 0 },
    ...[-1, 1.5, '1000', 86_400_001].map(maintenanceIntervalMs => ({ ...host.task, maintenanceIntervalMs })),
    { ...host.task, failureScanIntervalMs: 0 }]) {
    expect(() => parseNativeTaskInput(source, JSON.stringify({ ...host, task: value }))).toThrow('task')
  }
})
it('task未知键和基础host未知键都拒绝，错误不含配置秘密', () => {
  for (const value of [{ ...host, task: { ...host.task, extra: true } }, { ...host, extra: source.SESSION_SECRET },
    { ...host, runtime: { ...host.runtime, extra: true } }]) {
    let error: unknown
    try { parseNativeTaskInput(source, JSON.stringify(value)) } catch (failure) { error = failure }
    expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain(source.SESSION_SECRET)
  }
})
it('边界周期1毫秒和一天合法，损坏JSON与原配置错误保持严格拒绝', () => {
  expect(parseNativeTaskInput(source, JSON.stringify({ ...host, task: { maintenanceIntervalMs: 1, failureScanIntervalMs: 86_400_000 } })).task)
    .toEqual({ maintenanceIntervalMs: 1, failureScanIntervalMs: 86_400_000 })
  expect(() => parseNativeTaskInput(source, '{')).toThrow()
  expect(() => parseNativeTaskInput({ ...source, DEPLOY_TARGET: 'workers' }, JSON.stringify(host))).toThrow()
})
