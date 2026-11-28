import { describe, expect, it } from 'vitest'
import { assertGenerationRefundComplete, type GenerationRefundProof } from '#/server/generations/failure-store'

/** 每例独立构造历史记录，避免修改共享夹具掩盖损坏。 */
function proof(): GenerationRefundProof {
  return {
    generation: { id: 'g', userId: 'u', status: 'failed', refunded: 1, creditsCost: 10 },
    ledger: {
      userId: 'u', refId: 'g', reason: 'generation_refund', delta: 10,
      idempotencyKey: 'generation_refund:g', createdAt: '2026-10-27T00:00:00.000Z',
    },
    allocations: [{ ledgerKey: 'generation:g', grantId: 'grant', amount: 10, grant: { id: 'grant', userId: 'u' } }],
    fallbackGrants: [],
  }
}

/** 无分配的旧任务按退款流水原始时间证明永久回退批次。 */
function legacy(): GenerationRefundProof {
  const value = proof()
  value.allocations = []
  value.fallbackGrants = [{
    userId: 'u', source: 'generation_refund', refId: 'g', amount: 10,
    createdAt: value.ledger!.createdAt, expiresAt: null,
  }]
  return value
}

describe('生成退款完成证明', () => {
  it('原路分配以及旧任务永久退款均接受', () => {
    expect(() => assertGenerationRefundComplete(proof())).not.toThrow()
    expect(() => assertGenerationRefundComplete(legacy())).not.toThrow()
  })

  it('跨原批次的分配合计可证明原路退款', () => {
    const value = proof()
    value.allocations[0].amount = 4
    value.allocations.push({ ledgerKey: 'generation:g', grantId: 'second', amount: 6, grant: { id: 'second', userId: 'u' } })
    expect(() => assertGenerationRefundComplete(value)).not.toThrow()
  })

  it('零费用只需零额流水，已消费批次不参与历史证明', () => {
    const zero = proof()
    zero.generation.creditsCost = 0
    zero.ledger!.delta = 0
    zero.allocations = []
    expect(() => assertGenerationRefundComplete(zero)).not.toThrow()
    zero.fallbackGrants = legacy().fallbackGrants
    expect(() => assertGenerationRefundComplete(zero)).toThrow(/Generation refund/)
    zero.fallbackGrants = []
    const spent = { ...legacy().fallbackGrants[0], remaining: 0 }
    const value = legacy()
    value.fallbackGrants = [spent]
    expect(() => assertGenerationRefundComplete(value)).not.toThrow()
  })

  it.each<[string, (value: GenerationRefundProof) => void]>([
    ['成功状态', (v) => { v.generation.status = 'succeeded' }],
    ['未退款', (v) => { v.generation.refunded = 0 }],
    ['负费用', (v) => { v.generation.creditsCost = -1 }],
    ['非整费用', (v) => { v.generation.creditsCost = 0.5 }],
    ['无流水', (v) => { v.ledger = null }],
    ['流水归属', (v) => { v.ledger!.userId = 'other' }],
    ['流水对象', (v) => { v.ledger!.refId = 'other' }],
    ['流水原因', (v) => { v.ledger!.reason = 'purchase' }],
    ['流水金额', (v) => { v.ledger!.delta = 9 }],
    ['流水稳定键', (v) => { v.ledger!.idempotencyKey = 'generation_refund:other' }],
    ['无效时间', (v) => { v.ledger!.createdAt = 'invalid' }],
    ['扣费键', (v) => { v.allocations[0].ledgerKey = 'generation:other' }],
    ['缺批次', (v) => { v.allocations[0].grant = null }],
    ['批次身份', (v) => { v.allocations[0].grant!.id = 'other' }],
    ['批次归属', (v) => { v.allocations[0].grant!.userId = 'other' }],
    ['分配合计', (v) => { v.allocations[0].amount = 9 }],
    ['非整分配', (v) => { v.allocations[0].amount = 0.5 }],
    ['负分配', (v) => { v.allocations[0].amount = -10 }],
    ['重复分配', (v) => { v.allocations.push(v.allocations[0]) }],
    ['重复回退入账', (v) => { v.fallbackGrants = legacy().fallbackGrants }],
  ])('拒绝损坏的%s', (_name, mutate) => {
    const value = proof()
    mutate(value)
    expect(() => assertGenerationRefundComplete(value)).toThrow(/Generation refund/)
  })

  it.each<[string, (value: GenerationRefundProof) => void]>([
    ['缺回退', (v) => { v.fallbackGrants = [] }],
    ['重复回退', (v) => { v.fallbackGrants.push(v.fallbackGrants[0]) }],
    ['归属', (v) => { v.fallbackGrants[0].userId = 'other' }],
    ['来源', (v) => { v.fallbackGrants[0].source = 'purchase' }],
    ['对象', (v) => { v.fallbackGrants[0].refId = 'other' }],
    ['原始金额', (v) => { v.fallbackGrants[0].amount = 9 }],
    ['时间', (v) => { v.fallbackGrants[0].createdAt = '2026-10-28T00:00:00.000Z' }],
    ['非永久', (v) => { v.fallbackGrants[0].expiresAt = '2027-01-01' }],
  ])('拒绝旧任务回退批次损坏：%s', (_name, mutate) => {
    const value = legacy()
    mutate(value)
    expect(() => assertGenerationRefundComplete(value)).toThrow(/Generation refund/)
  })
})
