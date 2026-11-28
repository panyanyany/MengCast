import type { HandoffRow, HandoffStore } from '../../handoff'
import type { RuntimeDatabase } from './contracts'

/** 两种数据库共用固定SQL结构；原子资格由同一UPDATE的状态和截止时间决定。 */
export function createHandoffStore(db: RuntimeDatabase, dialect: 'd1' | 'postgres'): HandoffStore {
  const p = (n: number) => dialect === 'd1' ? '?' : `$${n}`
  return {
    async create(id, expiresAt) {
      await db.execute(`INSERT INTO photo_handoffs(id,state,expires_at) VALUES (${p(1)},'pending',${p(2)})`, [id, expiresAt])
    },
    read: id => db.first<HandoffRow>(`SELECT * FROM photo_handoffs WHERE id=${p(1)}`, [id]),
    async transition(id, from, to, now) {
      const result = await db.execute(`UPDATE photo_handoffs SET state=${p(1)} WHERE id=${p(2)} AND state=${p(3)} AND expires_at>${p(4)}`, [to,id,from,now])
      return result.changes === 1
    },
    expired: before => db.query<HandoffRow>(`SELECT * FROM photo_handoffs WHERE expires_at<=${p(1)} ORDER BY expires_at,id LIMIT 100`, [before]),
    async remove(id) { await db.execute(`DELETE FROM photo_handoffs WHERE id=${p(1)}`, [id]) },
  }
}
