/**
 * 有界的最近最少使用缓存。
 *
 * `maxEntries` 是必填的条目数上限；可选的 `maxWeight` 进一步限制总权重。
 * 每次写入都会先放入最新值，再按最近最少使用顺序淘汰，直到两个边界都满足。
 * 单个值若已经超过完整权重预算，则直接不缓存，也不会挤掉现有条目。
 * 键的版本语义由调用方负责；Session 缓存使用服务端提供的强文件版本标识。
 */
export interface LruCacheOptions<V> {
  maxEntries: number
  maxWeight?: number
  weigh?: (value: V) => number
}

export interface LruCache<V> {
  get(key: string): V | undefined
  has(key: string): boolean
  set(key: string, value: V): void
  delete(key: string): boolean
  clear(): void
  readonly size: number
  readonly weight: number
}

export function createLruCache<V>(options: LruCacheOptions<V>): LruCache<V> {
  const { maxEntries, maxWeight, weigh = () => 1 } = options
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive integer')
  }
  if (maxWeight !== undefined && (!Number.isFinite(maxWeight) || maxWeight < 0)) {
    throw new RangeError('maxWeight must be a non-negative number')
  }

  const entries = new Map<string, { value: V; weight: number }>()
  let weight = 0

  const remove = (key: string): boolean => {
    const existing = entries.get(key)
    if (!existing) return false
    entries.delete(key)
    weight -= existing.weight
    return true
  }

  return {
    get(key) {
      const existing = entries.get(key)
      if (!existing) return undefined
      // Re-insert so Map iteration order stays least- to most-recently used.
      entries.delete(key)
      entries.set(key, existing)
      return existing.value
    },
    has: (key) => entries.has(key),
    set(key, value) {
      const entryWeight = weigh(value)
      if (!Number.isFinite(entryWeight) || entryWeight < 0) {
        throw new RangeError('cache entry weight must be a non-negative finite number')
      }
      remove(key)
      if (maxWeight !== undefined && entryWeight > maxWeight) return
      entries.set(key, { value, weight: entryWeight })
      weight += entryWeight
      while (entries.size > maxEntries || (maxWeight !== undefined && weight > maxWeight)) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        remove(oldest)
      }
    },
    delete: remove,
    clear() {
      entries.clear()
      weight = 0
    },
    get size() {
      return entries.size
    },
    get weight() {
      return weight
    },
  }
}
