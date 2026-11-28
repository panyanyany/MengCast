import { utcDayStart } from '../../settings'

// D1原子准入断言与业务写入放入同一批次，失败回滚整批。
export async function generationsToday(db: D1Database, now: string) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM generations WHERE created_at >= ?').bind(utcDayStart(now)).first<number>('n')) ?? 0
}

export function dailyCapGuard(db: D1Database, cap: number, now: string) {
  if (cap <= 0) return []
  return [
    db.prepare('INSERT INTO generation_daily_guard (ok) SELECT COUNT(*) <= ? FROM generations WHERE created_at >= ?').bind(cap, utcDayStart(now)),
    db.prepare('DELETE FROM generation_daily_guard'),
  ]
}

// 必须在同一 batch 插入任务之后执行；活跃数包含本次任务，资格变化会令整批回滚。
export function generationEligibilityGuards(db: D1Database, userId: string, uploadId: string, maxActive = 3) {
  return [
    db.prepare("INSERT INTO generation_account_guard (ok) SELECT EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')").bind(userId),
    db.prepare('DELETE FROM generation_account_guard'),
    // 只有已完成对象写入和原子激活的上传可扣费准入，不能依赖HTTP预检。
    db.prepare("INSERT INTO generation_upload_guard (ok) SELECT EXISTS (SELECT 1 FROM uploads WHERE id = ? AND user_id = ? AND expired_at IS NULL AND write_state = 'ready')").bind(uploadId, userId),
    db.prepare('DELETE FROM generation_upload_guard'),
    db.prepare("INSERT INTO generation_active_guard (ok) SELECT COUNT(*) <= ? FROM generations WHERE user_id = ? AND status IN ('queued', 'processing')").bind(maxActive, userId),
    db.prepare('DELETE FROM generation_active_guard'),
  ]
}

