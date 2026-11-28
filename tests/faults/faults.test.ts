import { it } from 'vitest'

// E3 必须经过真实五分钟准入恢复，不缩短生产时间，也不修改数据库时间戳。
it.skipIf(process.env.RUN_ISOLATED_E3 !== '1')('三个真实编译进程付费崩溃窗口不重复扣费或提交', async () => {
  await import('./crash-windows')
}, 900000)

// E8 只关闭独占随机端口 Redis；已运行的测试/开发 Redis 不受影响。
it.skipIf(process.env.RUN_ISOLATED_E8 !== '1')('API与消费者独立停止及真实Redis AOF载回消息', async () => {
  await import('./redis-aof')
}, 180000)
