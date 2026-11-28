import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { setupTakedownRuntimeFixture, runtimeSessionId } from './takedown-runtime-fixture'

describe('真实默认Workers运行时支撑（基础能力）', () => {
  it('完整bindings、真实迁移/schema及健康接口，D1和R2读写不影响备份非目标键', async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      expect(f.url.hostname).toBe('127.0.0.1')
      expect(f.url.port).not.toBe('8787')
      for (const binding of ['DB', 'MEDIA', 'KV', 'VIDEO_QUEUE', 'EMAIL', 'ASSETS']) {
        expect(binding in f.env).toBe(true)
      }
      const migrations = await f.env.DB.prepare('SELECT name FROM d1_migrations ORDER BY name').all<{ name: string }>()
      expect(migrations.results.map(row => row.name)).toEqual(readdirSync('migrations').filter(name => name.endsWith('.sql')).sort())
      const columns = await f.env.DB.prepare('PRAGMA table_info(media_cleanup_targets)').all<{ name: string }>()
      expect(columns.results.map(row => row.name)).toContain('captured_live')
      const health = await f.worker.fetch('/api/health')
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, live: true, dependencies: { database: 'ready' }, time: expect.any(String) })
      await f.env.DB.exec('CREATE TABLE runtime_probe(id TEXT PRIMARY KEY,value TEXT NOT NULL)')
      await f.env.DB.prepare('INSERT INTO runtime_probe VALUES (?,?)').bind('probe', '真实D1读写').run()
      expect(await f.env.DB.prepare('SELECT * FROM runtime_probe').first()).toEqual({ id: 'probe', value: '真实D1读写' })
      await f.env.MEDIA.put('runtime/probe', '真实R2读写')
      expect(await (await f.env.MEDIA.get('runtime/probe'))?.text()).toBe('真实R2读写')
      await f.env.MEDIA.delete('runtime/probe')
      expect(await f.env.MEDIA.get('runtime/probe')).toBeNull()
      expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
    } finally { await f.close() }
  })

  for (const failDelete of [false, true]) it(`实际scheduled ${failDelete ? '维护原生失败' : '正常'}的outcome、日志及返回时会话状态`, async () => {
    const f = await setupTakedownRuntimeFixture()
    try {
      await f.seedExpiredSession(failDelete)
      f.harness.clearLogs()
      const result = await f.scheduled()
      const immediateSession = await f.session()
      const errors = f.harness.getLogs().filter(log => log.message.includes('runtime maintenance probe'))
      // 只输出合成探针及结果字段，绝不打印env、配置或非探针日志。
      process.stdout.write(`workers-runtime-observation ${JSON.stringify({ failDelete, result, immediateSession, errors })}\n`)
      expect(result).toMatchObject({ outcome: failDelete ? 'exception' : 'ok' })
      expect(immediateSession).toEqual(failDelete ? { id: runtimeSessionId } : null)
      // SDK未承诺将未捕获waitUntil异常放进结构日志；失败由outcome及持久状态证明。
      if (!failDelete) expect(errors).toEqual([])
      expect(await (await f.env.MEDIA.get(f.todayBackupKey))?.text()).toBe('runtime-existing-backup-marker')
      expect((await f.env.DB.prepare('SELECT COUNT(*) AS n FROM email_outbox').first<{ n: number }>())?.n).toBe(0)
    } finally { await f.close() }
  })

  it('关闭后新harness不继承前次D1/R2，重复关闭安全', async () => {
    const first = await setupTakedownRuntimeFixture()
    try {
      await first.env.DB.exec('CREATE TABLE runtime_isolation_probe(id INTEGER)')
      await first.env.MEDIA.put('runtime/isolation', 'first-only')
    } finally { await first.close(); await first.close() }
    const second = await setupTakedownRuntimeFixture()
    try {
      expect(await second.env.DB.prepare("SELECT name FROM sqlite_master WHERE name='runtime_isolation_probe'").first()).toBeNull()
      expect(await second.env.MEDIA.get('runtime/isolation')).toBeNull()
    } finally { await second.close() }
  })
})
