import type { ApplicationReadiness } from '../http-application'

/** 查询必要表验证迁移和D1可用性；空站也可就绪，探针不读取身份或写数据。 */
export async function workersReadiness(database: D1Database): Promise<ApplicationReadiness> {
  try {
    await database.prepare('SELECT 1 FROM users LIMIT 1').first()
    return { ok: true, live: true, dependencies: { database: 'ready' } }
  } catch (error) {
    // 保留原始D1错误及堆栈供运维定位，HTTP仅暴露固定状态。
    console.error('Workers database readiness failed', error)
    return { ok: false, live: true, dependencies: { database: 'unavailable' } }
  }
}
