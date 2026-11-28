import { expect, it } from 'vitest'
import { assertGenerationRefundComplete, assertGenerationRefundHistory,
  type GenerationRefundHistory, type GenerationRefundIdentity } from '#/server/generations/failure-store'

const identity: GenerationRefundIdentity = { id: 'task', userId: 'owner', creditsCost: 10 }
const createdAt = '2035-01-01T00:00:00.000Z'

/** 独立历史没有当前generation；两份真实批次身份共同证明原路金额。 */
function history(): GenerationRefundHistory {
  return {
    ledger: { userId: 'owner', refId: 'task', reason: 'generation_refund', delta: 10,
      idempotencyKey: 'generation_refund:task', createdAt },
    allocations: [
      { ledgerKey: 'generation:task', grantId: 'first', amount: 4, grant: { id: 'first', userId: 'owner' } },
      { ledgerKey: 'generation:task', grantId: 'second', amount: 6, grant: { id: 'second', userId: 'owner' } },
    ],
    fallbackGrants: [],
  }
}

/** 旧任务无原分配，唯一永久回退必须沿退款流水原始时间和费用。 */
function legacy(): GenerationRefundHistory {
  return { ...history(), allocations: [], fallbackGrants: [
    { userId: 'owner', source: 'generation_refund', refId: 'task', amount: 10, createdAt, expiresAt: null },
  ] }
}

it('只给费用身份即可证明原分配及legacy，原输入不变且不要求当前状态', () => {
  expect(Object.keys(identity)).toEqual(['id', 'userId', 'creditsCost'])
  for (const value of [history(), legacy()]) {
    const before = structuredClone(value)
    expect(() => assertGenerationRefundHistory(identity, value)).not.toThrow()
    expect(value).toEqual(before)
    // 同一历史不替代Complete状态门禁；两层职责保持独立。
    expect(() => assertGenerationRefundComplete({ ...value, generation: { ...identity, status: 'processing', refunded: 0 } }))
      .toThrow('Generation refund state mismatch')
  }
})

it('零费无需原分配或回退，额外回退仍拒绝', () => {
  const value = history()
  value.ledger = { ...value.ledger!, delta: 0 }
  value.allocations = []
  const zero = { ...identity, creditsCost: 0 }
  expect(() => assertGenerationRefundHistory(zero, value)).not.toThrow()
  value.fallbackGrants = legacy().fallbackGrants
  expect(() => assertGenerationRefundHistory(zero, value)).toThrow('Generation refund has unexpected fallback grant')
})

it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('独立身份仍拒绝非法费用%s', creditsCost => {
  expect(() => assertGenerationRefundHistory({ ...identity, creditsCost }, history()))
    .toThrow('Generation refund state mismatch')
})

it.each<[string, (value: GenerationRefundHistory) => void, string]>([
  ['流水缺失', v => { v.ledger = null }, 'ledger mismatch'],
  ['错误owner', v => { v.ledger!.userId = 'other' }, 'ledger mismatch'],
  ['错误任务', v => { v.ledger!.refId = 'other' }, 'ledger mismatch'],
  ['错误原因', v => { v.ledger!.reason = 'purchase' }, 'ledger mismatch'],
  ['错误金额', v => { v.ledger!.delta = 9 }, 'ledger mismatch'],
  ['错误稳定键', v => { v.ledger!.idempotencyKey = 'generation_refund:other' }, 'ledger mismatch'],
  ['无效时间', v => { v.ledger!.createdAt = 'invalid' }, 'ledger mismatch'],
  ['错误扣费键', v => { v.allocations[0].ledgerKey = 'generation:other' }, 'allocation mismatch'],
  ['缺少批次', v => { v.allocations[0].grant = null }, 'allocation mismatch'],
  ['错误批次归属', v => { v.allocations[0].grant!.userId = 'other' }, 'allocation mismatch'],
  ['重复批次', v => { v.allocations.push(v.allocations[0]) }, 'allocation mismatch'],
  ['非法分配', v => { v.allocations[0].amount = 0.5 }, 'allocation mismatch'],
  ['合计不足', v => { v.allocations[0].amount = 3 }, 'allocation total mismatch'],
  ['重复回退', v => { v.fallbackGrants = legacy().fallbackGrants }, 'has unexpected fallback grant'],
])('纯history保持错误类别：%s', (_name, mutate, message) => {
  const value = history()
  mutate(value)
  expect(() => assertGenerationRefundHistory(identity, value)).toThrow(`Generation refund ${message}`)
})

it.each<[string, (value: GenerationRefundHistory) => void]>([
  ['无回退', v => { v.fallbackGrants = [] }],
  ['多回退', v => { v.fallbackGrants.push(v.fallbackGrants[0]) }],
  ['错误归属', v => { v.fallbackGrants[0].userId = 'other' }],
  ['错误来源', v => { v.fallbackGrants[0].source = 'purchase' }],
  ['错误任务', v => { v.fallbackGrants[0].refId = 'other' }],
  ['错误费用', v => { v.fallbackGrants[0].amount = 9 }],
  ['不同时间', v => { v.fallbackGrants[0].createdAt = '2036-01-01' }],
  ['临时批次', v => { v.fallbackGrants[0].expiresAt = '2036-01-01' }],
])('纯legacy历史仍拒绝%s', (_name, mutate) => {
  const value = legacy()
  mutate(value)
  expect(() => assertGenerationRefundHistory(identity, value)).toThrow('Generation refund fallback grant mismatch')
})
