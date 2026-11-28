import { existsSync, readFileSync } from 'node:fs'
import { createTestHarness } from 'wrangler'
import { backupKey } from '../../src/server/backup'

const configPath = 'dist/workers/server/wrangler.json'
const sessionSecret = 'workers-runtime-test-session-secret-00000000'
export const runtimeSessionId = '0'.repeat(64)

/** 只读取公开登记键；空覆盖全部本机外发凭据，不读取或输出私有配置。 */
function isolatedSecrets() {
  const keys = readFileSync('.env.example', 'utf8').split('\n')
    .flatMap(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1] ?? [])
  return { ...Object.fromEntries(keys.map(key => [key, ''])), SESSION_SECRET: sessionSecret }
}

/** 真实构建默认Worker及完整bindings；每个harness使用独立内存状态和随机本机端口。 */
export async function setupTakedownRuntimeFixture() {
  if (!existsSync(configPath)) throw new Error('Workers专项缺少独立后端产物，请以Workers目标运行 pnpm build:full')
  const secrets = isolatedSecrets()
  const harness = createTestHarness({ workers: [{ configPath, secrets,
    vars: { EMAIL_FROM: '', ADMIN_EMAILS: '' },
  }] })
  try {
    const { url } = await harness.listen()
    const worker = harness.getWorker<Env>()
    const env = await worker.getEnv()
    // 错误只标识公开键，不能让测试失败信息回显实际secret值。
    for (const [key, value] of Object.entries(secrets)) {
      if (Reflect.get(env, key) !== value) throw new Error(`Workers测试secret覆盖失败: ${key}`)
    }
    await worker.applyD1Migrations('DB')
    const todayBackupKey = backupKey(new Date().toISOString().slice(0, 10))
    await env.MEDIA.put(todayBackupKey, 'runtime-existing-backup-marker')
    let closing: Promise<void> | undefined
    return {
      harness, worker, env, url, todayBackupKey,
      /** 过期会话是正常维护输入，不构造未来清理业务或账务状态。 */
      async seedExpiredSession(failDelete = false) {
        const now = new Date().toISOString()
        await env.DB.batch([
          env.DB.prepare('INSERT INTO users(id,email,created_at) VALUES (?,?,?)')
            .bind('runtime-user', 'runtime-user@example.test', now),
          env.DB.prepare('INSERT INTO sessions(id,user_id,expires_at,created_at) VALUES (?,?,?,?)')
            .bind(runtimeSessionId, 'runtime-user', '2000-01-01T00:00:00.000Z', now),
        ])
        if (failDelete) await env.DB.prepare(`CREATE TRIGGER runtime_session_delete BEFORE DELETE ON sessions
          WHEN OLD.id='${runtimeSessionId}' BEGIN SELECT RAISE(ABORT,'runtime maintenance probe'); END`).run()
      },
      /** scheduled结果与日志由测试直接读取；不靠延时伪造后台完成。 */
      scheduled: () => worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date() }),
      session: () => env.DB.prepare('SELECT id FROM sessions WHERE id=?').bind(runtimeSessionId).first<{ id: string }>(),
      /** 重复关闭复用同一任务，失败场景也必须释放全部workerd资源。 */
      close() { return closing ??= harness.close() },
    }
  } catch (error) {
    await harness.close()
    throw error
  }
}
