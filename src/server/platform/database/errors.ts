import { CreditIdempotencyConflictError } from './transactions'

// 只识别账务流水幂等键；其它唯一约束和 CHECK 仍由调用方原样抛出。
export function isLedgerIdempotencyConflict(error: unknown): boolean {
  if (error instanceof CreditIdempotencyConflictError) return true
  if (!error || typeof error !== 'object') return false
  const failure = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  // PostgreSQL 使用结构化身份，不能根据可能本地化的错误文案猜测约束。
  if (failure.code === '23505') {
    return failure.table === 'credit_ledger' && failure.constraint === 'credit_ledger_idempotency_key_key'
  }
  // SQLite/D1 的唯一约束消息列出表和完整列集合；锚定整句，拒绝复合键及模糊子串。
  return typeof failure.message === 'string' &&
    /^(?:D1_ERROR: )?UNIQUE constraint failed: credit_ledger\.idempotency_key(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(failure.message)
}

// 命名 CHECK 才能归因到允许恢复的操作；沿 cause 查找时保留原异常和循环保护。
export function isCheckViolation(error: unknown, constraintName: string): boolean {
  if (!constraintName) return false
  const visited = new Set<object>()
  let current = error
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current)
    const failure = current as { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown }
    if (failure.code === '23514') return failure.constraint === constraintName
    if (typeof failure.message === 'string') {
      // D1 保留 SQLite 原始消息并加协议后缀；扩展码必须与 CHECK 类型一致。
      const message = failure.message.replace(/^D1_ERROR: /, '').replace(
        /: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_CHECK\))?$/, '',
      )
      if (message === `CHECK constraint failed: ${constraintName}`) return true
    }
    // 其它已识别的约束身份优先，不能借嵌套 cause 改判为预期错误。
    if (failure.code === '23505') return false
    current = failure.cause
  }
  return false
}

// 分配明细先于流水插入：这里只报告精确约束，调用方还必须核对已完成退款流水。
export function isCreditAllocationConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const failure = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  if (failure.code === '23505') {
    return failure.table === 'credit_allocations' && failure.constraint === 'credit_allocations_pkey'
  }
  return typeof failure.message === 'string' &&
    /^(?:D1_ERROR: )?UNIQUE constraint failed: credit_allocations\.ledger_key, credit_allocations\.grant_id(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_PRIMARYKEY\))?)?$/.test(failure.message)
}

/** 只报告支付事件完整唯一键，是否已完成仍由业务读取证明。 */
export function isPaymentEventConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const failure = error as { code?: unknown; table?: unknown; constraint?: unknown; message?: unknown }
  if (failure.code === '23505')
    return failure.table === 'payment_events' && failure.constraint === 'payment_events_provider_event_id_key'
  // D1 消息必须包含完整列集合及正确扩展码，额外前后内容均不视为幂等冲突。
  return typeof failure.message === 'string' &&
    /^(?:D1_ERROR: )?UNIQUE constraint failed: payment_events\.provider, payment_events\.event_id(?:: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_UNIQUE\))?)?$/.test(failure.message)
}
