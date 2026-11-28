import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.unstubAllEnvs())

// 错误示范：把真实进程故障实验加入默认测试，可能意外停止服务；缺开关必须先于任何连接失败。
it.each([
  ['crash-windows', 'RUN_ISOLATED_E3'],
  ['redis-aof', 'RUN_ISOLATED_E8'],
])('故障实验 %s 未显式启用时不访问数据库或启动服务', async (file, flag) => {
  vi.stubEnv(flag, '')
  vi.stubEnv('TEST_DATABASE_URL', 'invalid')
  vi.stubEnv('TEST_REDIS_URL', 'invalid')
  await expect(import(`../faults/${file}.ts`)).rejects.toThrow(`Set ${flag}=1`)
})
