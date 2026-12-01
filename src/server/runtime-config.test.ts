import { describe, expect, it } from 'vitest'
import { parseServerPort } from './runtime-config'

describe('server runtime configuration', () => {
  it('uses the caller fallback only when PORT is unset', () => {
    expect(parseServerPort(undefined, 5174)).toBe(5174)
    expect(parseServerPort('0', 5174)).toBe(0)
    expect(parseServerPort('65535', 0)).toBe(65_535)
  })

  it.each(['', '-1', '1.5', '12x', ' 80 ', '65536'])(
    'rejects invalid PORT value %j',
    (value) => {
      expect(() => parseServerPort(value, 0)).toThrow(RangeError)
    },
  )
})
