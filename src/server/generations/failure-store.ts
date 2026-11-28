export interface GenerationFailureCommand {
  generationId: string
  code: string
  message: string
  now: string
  expectedRequestId?: string
}

export interface GenerationFailureStore {
  /** 仅 queued/processing 转换并完成退款时返回 true；缺失或成功任务返回 false。 */
  fail(command: GenerationFailureCommand): Promise<boolean>
}

/** 缺行任务只凭可信冻结身份核验原扣费及完整退款历史，不负责补退款。 */
export interface MissingGenerationRefundCommand { generationId: string; userId: string }
export interface GenerationRefundHistoryStore {
  assertMissingRefund(command: MissingGenerationRefundCommand): Promise<void>
}

/** 独立费用身份来自可信任务或后继原扣费证明，不需要伪造当前任务状态。 */
export interface GenerationRefundIdentity {
  id: string
  userId: string
  creditsCost: number
}

export interface GenerationRefundHistory {
  ledger: {
    userId: string; refId: string | null; reason: string; delta: number
    idempotencyKey: string; createdAt: string
  } | null
  allocations: {
    ledgerKey: string; grantId: string; amount: number
    grant: { id: string; userId: string } | null
  }[]
  fallbackGrants: {
    userId: string; source: string; refId: string | null; amount: number
    createdAt: string; expiresAt: string | null
  }[]
}

/** 当前任务状态与持久退款历史共同证明完成，外部旧合同保持不变。 */
export interface GenerationRefundProof extends GenerationRefundHistory {
  generation: GenerationRefundIdentity & { status: string; refunded: number }
}

/** 当前完成门禁独立于历史规则；状态不符时保持原错误类别。 */
export function assertGenerationRefundComplete(proof: GenerationRefundProof): void {
  if (proof.generation.status !== 'failed' || proof.generation.refunded !== 1) {
    throw new Error('Generation refund state mismatch')
  }
  assertGenerationRefundHistory(proof.generation, proof)
}

/** 原扣费独立确定历史费用；不能用退款流水金额自证费用，也不能把缺失当零。 */
export function generationRefundIdentityFromDebit(command: MissingGenerationRefundCommand,
  debit: GenerationRefundHistory['ledger']): GenerationRefundIdentity {
  if (!debit || debit.userId !== command.userId || debit.refId !== command.generationId
    || debit.reason !== 'generation' || debit.idempotencyKey !== `generation:${command.generationId}`
    || !Number.isSafeInteger(debit.delta) || debit.delta > 0 || !Number.isFinite(Date.parse(debit.createdAt))) {
    throw new Error('Generation refund debit mismatch')
  }
  return { id: command.generationId, userId: command.userId, creditsCost: debit.delta === 0 ? 0 : -debit.delta }
}

/** 只核可信费用身份与完整历史，不以当前余额或剩余批次证明历史入账。 */
export function assertGenerationRefundHistory(identity: GenerationRefundIdentity, history: GenerationRefundHistory): void {
  const { ledger, allocations, fallbackGrants } = history
  if (!Number.isSafeInteger(identity.creditsCost) || identity.creditsCost < 0) {
    throw new Error('Generation refund state mismatch')
  }
  if (!ledger || ledger.userId !== identity.userId || ledger.refId !== identity.id
    || ledger.reason !== 'generation_refund' || ledger.delta !== identity.creditsCost
    || ledger.idempotencyKey !== `generation_refund:${identity.id}`
    || !Number.isFinite(Date.parse(ledger.createdAt))) {
    throw new Error('Generation refund ledger mismatch')
  }
  // 每项必须对应原扣费键及同账户的真实批次；重复批次不能充当两份分配。
  const grantIds = new Set<string>()
  let allocated = 0
  for (const allocation of allocations) {
    if (allocation.ledgerKey !== `generation:${identity.id}`
      || !allocation.grant || allocation.grant.id !== allocation.grantId
      || allocation.grant.userId !== identity.userId || grantIds.has(allocation.grantId)
      || !Number.isSafeInteger(allocation.amount) || allocation.amount <= 0) {
      throw new Error('Generation refund allocation mismatch')
    }
    grantIds.add(allocation.grantId)
    allocated += allocation.amount
  }
  if (allocations.length && allocated !== identity.creditsCost) {
    throw new Error('Generation refund allocation total mismatch')
  }
  // 零费用无需创建零额批次；有原分配时也不能另有回退退款而重复入账。
  if (allocations.length || identity.creditsCost === 0) {
    if (fallbackGrants.length) throw new Error('Generation refund has unexpected fallback grant')
    return
  }
  const fallback = fallbackGrants[0]
  if (fallbackGrants.length !== 1 || fallback.userId !== identity.userId
    || fallback.source !== 'generation_refund' || fallback.refId !== identity.id
    || fallback.amount !== identity.creditsCost || fallback.createdAt !== ledger.createdAt
    || fallback.expiresAt !== null) {
    throw new Error('Generation refund fallback grant mismatch')
  }
}

/** 条件失败不能用空串或null放宽为通用失败；原调用方省略保持兼容。 */
export function assertFailureRequest(command: GenerationFailureCommand): void {
  if (command.expectedRequestId !== undefined && (typeof command.expectedRequestId !== 'string' || !command.expectedRequestId.length)) {
    throw new Error('Invalid expected generation request')
  }
}
