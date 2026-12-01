import type { RawObject } from './types'

export function isObject(value: unknown): value is RawObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** 读取动态键时只接受对象自身属性，避免意外落入 Object.prototype。 */
export function ownRecordValue<T>(
  record: Readonly<Record<string, T>> | null | undefined,
  key: string,
): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined
}

export function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, current) => {
    if (!isObject(current)) return current
    return Object.fromEntries(Object.entries(current).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  })
}

export function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right)
}
