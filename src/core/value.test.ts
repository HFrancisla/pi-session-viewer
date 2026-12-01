import { describe, expect, it } from 'vitest'
import { ownRecordValue, sameJson } from './value'

describe('ownRecordValue', () => {
  it('只读取自身属性，不把 Object.prototype 当成业务记录', () => {
    const record: Record<string, number> = { own: 1 }

    expect(ownRecordValue(record, 'own')).toBe(1)
    expect(ownRecordValue(record, 'constructor')).toBeUndefined()
    expect(ownRecordValue(record, 'toString')).toBeUndefined()
  })
})

describe('sameJson', () => {
  it('treats JSON object property order as insignificant at every depth', () => {
    expect(sameJson(
      { z: 1, nested: { beta: true, alpha: ['x', { b: 2, a: 1 }] } },
      { nested: { alpha: ['x', { a: 1, b: 2 }], beta: true }, z: 1 },
    )).toBe(true)
  })

  it('keeps array order and values significant', () => {
    expect(sameJson({ items: [1, 2] }, { items: [2, 1] })).toBe(false)
    expect(sameJson({ value: 1 }, { value: 2 })).toBe(false)
  })
})
