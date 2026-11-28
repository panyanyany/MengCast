import { expect, it } from 'vitest'
import { generationRefundIdentityFromDebit, type GenerationRefundHistory } from '#/server/generations/failure-store'

const command = { generationId: 'task', userId: 'owner' }
/** 独立原扣费记录，不含退款流水、当前任务或余额。 */
function debit(): NonNullable<GenerationRefundHistory['ledger']> {
  return { userId: 'owner', refId: 'task', reason: 'generation', delta: -10,
    idempotencyKey: 'generation:task', createdAt: '2035-01-01T00:00:00.000Z' }
}

it.each([-10, Number.MIN_SAFE_INTEGER, 0, -0])('合法非正整数%s独立确定费用，零统一为正零且不改输入', delta => {
  const value = { ...debit(), delta }, before = { ...value }
  const result = generationRefundIdentityFromDebit(command, value)
  expect(result).toEqual({ id: 'task', userId: 'owner', creditsCost: delta === 0 ? 0 : -delta })
  expect(Object.is(result.creditsCost, -0)).toBe(false)
  expect(value).toEqual(before)
})

it('缺少原扣费不能推断零费用', () => {
  expect(() => generationRefundIdentityFromDebit(command, null)).toThrow('Generation refund debit mismatch')
})

it.each([1, 0.5, -0.5, NaN, Infinity, -Infinity, Number.MIN_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER + 1])(
  '拒绝非法原扣费delta %s', delta => {
    expect(() => generationRefundIdentityFromDebit(command, { ...debit(), delta })).toThrow('Generation refund debit mismatch')
  })

it.each<[string, (value: NonNullable<GenerationRefundHistory['ledger']>) => void]>([
  ['owner', v => { v.userId = 'other' }],
  ['ref', v => { v.refId = 'other' }],
  ['NULL ref', v => { v.refId = null }],
  ['reason', v => { v.reason = 'generation_refund' }],
  ['key', v => { v.idempotencyKey = 'generation:other' }],
  ['time', v => { v.createdAt = 'invalid' }],
])('原扣费%s必须精确匹配可信目标', (_name, mutate) => {
  const value = debit()
  mutate(value)
  expect(() => generationRefundIdentityFromDebit(command, value)).toThrow('Generation refund debit mismatch')
})
