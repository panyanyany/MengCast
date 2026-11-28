import type { Pool } from 'pg'
import type { PaymentCommit, PaymentEventCommit, PaymentOrderCommit, PaymentRenewalCommit } from '../../payments/fulfillment-store'
import type { RuntimeDatabase } from './contracts'
import { createD1CreditTransactions } from './d1-transactions'
import { withPostgresAccountTransaction, withPostgresTransaction } from './postgres-transactions'
import { paymentEventWrite } from './payment-event-write'
import { commitSubscriptionState } from './subscription-state-write'
import { commitD1Payment } from './d1-payment-order'
import { commitPostgresPayment } from './postgres-payment-order'
import { commitD1Renewal } from './d1-payment-renewal'
import { commitPostgresRenewal } from './postgres-payment-renewal'

type PaymentSource = { backend: 'd1'; database: D1Database } | { backend: 'postgres'; pool: Pool }

/** 平台在装配时选择一次；命令只分派业务职责，不再交叉判断平台与字段组合。 */
export function createPaymentCommit(source: PaymentSource) {
  const payment = source.backend === 'd1'
    ? (command: PaymentOrderCommit) => commitD1Payment(source.database, command)
    : (command: PaymentOrderCommit) => commitPostgresPayment(source.pool, command)
  const renewal = source.backend === 'd1'
    ? (command: PaymentRenewalCommit) => commitD1Renewal(source.database, command)
    : (command: PaymentRenewalCommit) => commitPostgresRenewal(source.pool, command)
  return (command: PaymentCommit) => {
    switch (command.kind) {
      case 'event': return commitPaymentEvent(source, command)
      case 'state': return commitSubscriptionState(source, command)
      case 'renewal': return renewal(command)
      case 'payment': case 'mismatch': case 'activation': return payment(command)
    }
  }
}

/** 只登记事件；失败记录可替换，已成功事件必须保留原生唯一冲突。 */
async function commitPaymentEvent(source: PaymentSource, command: PaymentEventCommit) {
  const p = source.backend === 'd1' ? '?' : '$1'
  const q = source.backend === 'd1' ? '?' : '$2'
  const statements = [{ sql: `DELETE FROM payment_events WHERE provider=${p} AND event_id=${q} AND status='failed'`, parameters: [command.event.provider, command.event.eventId] }, paymentEventWrite(source.backend, command.event)]
  let eventChanges: number
  if (source.backend === 'd1') {
    if (command.accountIds.length) {
      const result = await createD1CreditTransactions(source.database).execute({ accountIds: command.accountIds,
        steps: statements.map(write => ({ kind: 'write', ...write })) })
      eventChanges = result.writes[1].changes
    } else {
      const result = await source.database.batch(statements.map(write => source.database.prepare(write.sql).bind(...write.parameters)))
      eventChanges = result[1].meta.changes
    }
  } else {
    const execute = async (db: RuntimeDatabase) => {
      await db.execute(statements[0].sql, statements[0].parameters)
      return (await db.execute(statements[1].sql, statements[1].parameters)).changes
    }
    eventChanges = command.accountIds.length
      ? await withPostgresAccountTransaction(source.pool, command.accountIds, execute)
      : await withPostgresTransaction(source.pool, execute)
  }
  return { eventChanges, orderChanges: 0 }
}
