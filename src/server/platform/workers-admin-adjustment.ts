import { adjustAdminCredits as adjust } from '../admin-credit-adjustment'
import { createD1AdminAdjustmentStore } from './database/d1-admin-credit-store'

/** 旧D1入口显式转换原生能力，命令身份和原子审计仍由同一公共服务处理。 */
export function adjustAdminCredits(db: D1Database, ...args: [adminUserId: string, userId: string, body: Parameters<typeof adjust>[3]]) {
  return adjust(createD1AdminAdjustmentStore(db), ...args)
}
