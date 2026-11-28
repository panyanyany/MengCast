import { expect, it, vi } from 'vitest'
import { parseJsonRecord } from '../../src/server/util'

it('未配置保空映射，字符串值完整保留，不静默删除条目', () => {
  expect(parseJsonRecord(undefined)).toEqual({})
  expect(parseJsonRecord('')).toEqual({})
  expect(parseJsonRecord('{"package":"sku-1","中文":"值","empty":""}')).toEqual({ package: 'sku-1', 中文: '值', empty: '' })
  const result = parseJsonRecord('{"__proto__":"sku-safe"}')
  expect(Object.hasOwn(result, '__proto__')).toBe(true)
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
})

it('损坏JSON的原SyntaxError和stack穿透，不转成未配置', () => {
  const parse = JSON.parse
  let original: unknown
  const spy = vi.spyOn(JSON, 'parse').mockImplementation((value: string) => {
    try { return parse(value) } catch (error) { original = error; throw error }
  })
  try {
    let actual: unknown
    try { parseJsonRecord('{broken') } catch (error) { actual = error }
    expect(actual).toBeInstanceOf(SyntaxError)
    expect(actual).toBe(original)
    expect((actual as Error).stack).toBe((original as Error).stack)
  } finally { spy.mockRestore() }
})

it.each(['null', '[]', '7', 'true', '"scalar"', '{"package":null}', '{"package":7}', '{"package":{"id":"sku"}}'])('错误映射明确失败：%s', value => {
  expect(() => parseJsonRecord(value)).toThrow('Invalid product mapping')
})
