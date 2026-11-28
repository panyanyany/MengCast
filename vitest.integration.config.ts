import { defineConfig } from 'vitest/config'

/** 验证显式隔离目标，禁止集成测试借用默认开发服务。 */
export function integrationTargets(env: Record<string, string | undefined>) {
  // 固定本机独立实例身份；更换测试设施时需同时审查这份白名单。
  const read = (key: string, port: string, path: string, protocols: string[], user?: string) => {
    const value = env[key]
    if (!value) throw new Error(`集成测试缺少 ${key}，必须显式指定独立测试目标`)
    let url: URL
    try { url = new URL(value) } catch {
      throw new Error(`集成测试 ${key} 格式错误`)
    }
    if (!protocols.includes(url.protocol) || url.hostname !== '127.0.0.1'
      || url.port !== port || url.pathname !== path || !url.password
      || (user !== undefined && url.username !== user) || url.search || url.hash) {
      // 不回显地址或底层解析错误，避免密码进入 CI 日志。
      throw new Error(`集成测试 ${key} 不是批准的独立测试目标`)
    }
    return value
  }
  return {
    databaseUrl: read('TEST_DATABASE_URL', '55432', '/shrimpreel_test', ['postgres:', 'postgresql:'], 'shrimpreel_test'),
    redisUrl: read('TEST_REDIS_URL', '56379', '/0', ['redis:']),
  }
}

export default defineConfig(() => {
  integrationTargets(process.env)
  return {
    resolve: { tsconfigPaths: true },
    test: { include: ['tests/integration/**/*.test.ts'], environment: 'node' },
  }
})
