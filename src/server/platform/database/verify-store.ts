import type { RuntimeDatabase } from './contracts'

/** 输出必须仍存在、未到期、未下架，且账户有效；不读取任何个人字段。 */
export function createVerifyQuery(db: RuntimeDatabase, dialect: 'd1' | 'postgres') {
  return (id: string) => db.first<{ provider: string; created_at: string; completed_at: string | null }>(
    `SELECT g.provider,g.created_at,g.completed_at FROM generations g JOIN users u ON u.id=g.user_id
    WHERE g.id=${dialect === 'd1' ? '?' : '$1'} AND g.status='succeeded' AND g.removed_at IS NULL
    AND g.expired_at IS NULL AND g.output_r2_key IS NOT NULL AND g.output_r2_key<>'' AND u.status='active'`,[id])
}
