import type { PoolClient } from 'pg'
import { planRedeem } from '../../redeem-policy'
import type { RedeemCodeRow, RedeemStore } from '../../redeem-store'
import { applyPostgresLedger } from './postgres-credits'
import { withPostgresAccountTransaction } from './postgres-transactions'

/** 先账户锁再兑换码行锁，名额、使用记录和账务共用同一原生事务。 */
export function createPostgresRedeemStore(pool: { connect(): Promise<PoolClient> }): RedeemStore {
  return { redeem(command) {
    return withPostgresAccountTransaction(pool, [command.userId], async db => {
      const row = await db.first<RedeemCodeRow>('SELECT * FROM redeem_codes WHERE code=$1 FOR UPDATE', [command.code])
      const redeemed = Boolean(await db.first('SELECT 1 FROM redeem_uses WHERE code=$1 AND user_id=$2', [command.code,command.userId]))
      const plan = planRedeem(command, { row, redeemed })
      await db.execute('INSERT INTO redeem_uses(code,user_id,created_at) VALUES ($1,$2,$3)', [command.code,command.userId,command.now])
      await db.execute('UPDATE redeem_codes SET used_count=used_count+1 WHERE code=$1', [command.code])
      // 不吞唯一或 CHECK：正常重复由锁后政策识别，损坏状态及未知约束保留原错。
      await applyPostgresLedger(db, plan.ledger, command.now)
      return plan.result
    })
  } }
}
