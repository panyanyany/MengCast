import { postgresErrorForTransport, postgresErrorLogValue } from '../postgres-diagnostics'
import { backupPostgres, POSTGRES_BACKUP_PREFIX, type PostgresBackupDependencies } from './postgres-backup'
import type { ApiRedis } from './redis-api'
import { alertBucket, notifyAlertChat, type HealthDependencies } from '../alerts'
import { enqueueEmails, deliverEmail } from '../email'

/** 每日计数与第三失败事实共用一键；原子预算不是dump互斥租约。 */
export function dailyBackupStateKey(project: string, day: string) {
  return `app:${Buffer.from(project).toString('base64url')}:backup:${day}`
}
const RESERVE = `local current=redis.call('HGET',KEYS[1],'attempts')
if current and not string.match(current,'^[0-3]$') then return redis.error_reply('Invalid backup attempts') end
local n=tonumber(current or '0')
if n>=3 then return {0,redis.call('HGET',KEYS[1],'failure') or ''} end
n=redis.call('HINCRBY',KEYS[1],'attempts',1)
redis.call('EXPIRE',KEYS[1],172800)
return {n,''}`
export interface PostgresDailyBackupDependencies extends PostgresBackupDependencies {
  storage: PostgresBackupDependencies['storage'] & { head(key: string): Promise<{ size: number } | null> }
  redis: ApiRedis
  project: string
  health: HealthDependencies
}
/** 严格先入箱，外部发送沿现邮件租约；失败事实保留，下一轮可补箱但不再dump。 */
async function notifyThirdFailure(deps: PostgresDailyBackupDependencies, day: string, detail: string, now: Date) {
  const alert = { kind: 'backup_failed' as const, count: 3, total: null, windowMinutes: 1440, detail }
  const emails = deps.health.adminEmails().map(to => ({ key: `admin_alert:backup_failed:${day}:${to}`,
    to, locale: 'zh' as const, template: 'admin_alert' as const, params: alert }))
  const ids = await enqueueEmails(deps.health.email, emails)
  // 仅新增行立即投递；已持久pending由原通知Cron恢复，不能二次入箱丢失新增身份。
  for (const id of ids) await deliverEmail(deps.health.email, id)
  await notifyAlertChat(deps.health, alert, alertBucket(now.getTime()))
}
/** HEAD非404、预算Redis错在备份catch之外直抛；真实dump失败通知后仍抛原Error及stack。 */
export async function runDailyPostgresBackup(deps: PostgresDailyBackupDependencies, now = new Date()) {
  const day = now.toISOString().slice(0, 10), key = `${POSTGRES_BACKUP_PREFIX}${day}.sql.gz`
  if (await deps.storage.head(key) !== null) return null
  const state = dailyBackupStateKey(deps.project, day)
  const reserved = await deps.redis.run(client => client.eval(RESERVE, 1, state))
  if (!Array.isArray(reserved) || reserved.length !== 2 || !Number.isInteger(reserved[0])
    || reserved[0] < 0 || reserved[0] > 3 || typeof reserved[1] !== 'string') throw new Error('Invalid backup reservation')
  const attempt = reserved[0], priorFailure = reserved[1]
  if (attempt === 0) {
    if (priorFailure) await notifyThirdFailure(deps, day, priorFailure, now)
    return null
  }
  try {
    return await backupPostgres(deps, now)
  } catch (error) {
    // Redis 和告警共用安全消息，备份调用者仍收到原异常。
    const detail = (postgresErrorForTransport(error)?.message ?? (error instanceof Error ? error.message : String(error))).slice(0, 300)
    console.error('[alert] postgres backup failed', detail)
    if (attempt === 3) {
      try {
        await deps.redis.run(client => client.hset(state, 'failure', detail || 'Backup failed'))
        await notifyThirdFailure(deps, day, detail || 'Backup failed', now)
      } catch (notificationError) {
        // 保留备份主错误身份；通知/Redis次生错误仍可由cause日志定位，不能伪报备份成功。
        console.error('[alert] postgres backup failure notification failed', postgresErrorLogValue(notificationError))
      }
    }
    throw error
  }
}
