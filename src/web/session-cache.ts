import { createLruCache } from '../core/lru-cache'
import type { ContextProjection, ParsedSession } from '../core/types'

/**
 * A session the browser has already parsed.
 *
 * Revisiting a session is the viewer's most common expensive gesture: the server
 * ships the whole JSONL (megabytes), the browser receives it, parses the JSON, and
 * builds the timeline. Keeping only the parsed result turns that work into a lookup
 * without retaining a second full copy of the source JSONL.
 *
 * `token` 与 `fileVersion` 共同标识缓存中的精确文件版本；`modifiedAt` 仅用于
 * 展示与排序。缓存条目保留这些字段，使恢复会话时无需再次向服务端查询版本。
 */
export interface CachedSession {
  token: string
  modifiedAt: string
  fileVersion: string
  estimatedBytes: number
  parsed: ParsedSession
  contextProjections: Record<string, ContextProjection> | null
}

export interface SessionCachePolicy {
  maxEntries: number
  maxBytes: number
}

export interface SessionCache {
  recall(key: string): CachedSession | undefined
  remember(entry: CachedSession): void
  clear(): void
  readonly entries: number
  readonly bytes: number
}

const PARSED_ENTRY_OVERHEAD_BYTES = 256
const BRANCH_OVERHEAD_BYTES = 160
const WARNING_OVERHEAD_BYTES = 192
const PROJECTION_OVERHEAD_BYTES = 192
const EXCLUSION_OVERHEAD_BYTES = 128

/**
 * Parsed JSON retains the textual payload plus object/array/index overhead that
 * source length alone cannot represent. This deliberately estimates only data
 * the cache keeps alive; the original source string is released after parsing.
 */
export function estimateCachedSessionBytes(
  sourceTextLength: number,
  parsed: ParsedSession,
  contextProjections: Record<string, ContextProjection> | null,
): number {
  const projectionOverhead = contextProjections
    ? Object.values(contextProjections).reduce(
        (total, projection) => total
          + PROJECTION_OVERHEAD_BYTES
          + Object.keys(projection.excluded).length * EXCLUSION_OVERHEAD_BYTES,
        0,
      )
    : 0
  return sourceTextLength * 2
    + parsed.entries.length * PARSED_ENTRY_OVERHEAD_BYTES
    + parsed.branches.length * BRANCH_OVERHEAD_BYTES
    + parsed.warnings.length * WARNING_OVERHEAD_BYTES
    + projectionOverhead
}

/**
 * A session's identity for caching purposes.
 *
 * 仅有 token 不足以识别版本：Pi 会在 Viewer 打开期间继续追加 Session。
 * 服务端提供的 `fileVersion` 来自文件身份、ctime、mtime 与大小，文件发生变化时
 * 会直接形成新的缓存键；`modifiedAt` 不再承担版本判断职责。
 */
export function sessionCacheKey(token: string, fileVersion: string): string {
  return `${token}\u0000${fileVersion}`
}

/**
 * Parsed entries and projections retain strings/objects derived from the source.
 * The caller records a conservative estimate from the source text length without
 * keeping the source string itself alive.
 */
function estimateBytes(entry: CachedSession): number {
  return entry.estimatedBytes
}

/**
 * Bounded by bytes, not by count: one conversation can be 20 MB parsed, and an
 * unbounded cache would turn "browse a few sessions" into an out-of-memory tab.
 * Six entries of roughly 16 MB fit; the largest sessions simply do not stay.
 */
const DEFAULT_POLICY: SessionCachePolicy = { maxEntries: 6, maxBytes: 96 * 1024 * 1024 }

export function createSessionCache(policy: SessionCachePolicy = DEFAULT_POLICY): SessionCache {
  const cache = createLruCache<CachedSession>({
    maxEntries: policy.maxEntries,
    maxWeight: policy.maxBytes,
    weigh: estimateBytes,
  })
  const keyByToken = new Map<string, string>()

  const cleanIndexes = (): void => {
    for (const [token, key] of keyByToken) {
      if (!cache.has(key)) keyByToken.delete(token)
    }
  }

  return {
    recall: (key) => cache.get(key),
    remember(entry) {
      const key = sessionCacheKey(entry.token, entry.fileVersion)
      const previousKey = keyByToken.get(entry.token)
      if (previousKey && previousKey !== key) cache.delete(previousKey)
      cache.set(key, entry)
      if (cache.has(key)) {
        keyByToken.set(entry.token, key)
      } else {
        // A newer version that is too large to cache must invalidate any older
        // index entry rather than leave a stale key behind.
        keyByToken.delete(entry.token)
      }

      cleanIndexes()
    },
    clear: () => {
      cache.clear()
      keyByToken.clear()
    },
    get entries() {
      return cache.size
    },
    get bytes() {
      return cache.weight
    },
  }
}

/** The viewer's single client-side session cache. */
export const sessionCache = createSessionCache()
