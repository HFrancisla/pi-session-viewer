import { describe, expect, it } from 'vitest'
import { parseSessionJsonl } from '../core/session-parser'
import { createSessionCache, estimateCachedSessionBytes, sessionCacheKey } from './session-cache'

function entry(content: string, token = 'test-token', fileVersion = 'v1', modifiedAt = 'm1') {
  const parsed = parseSessionJsonl(content, 'session.jsonl')
  return {
    token,
    modifiedAt,
    fileVersion,
    estimatedBytes: estimateCachedSessionBytes(content.length, parsed, null),
    parsed,
    contextProjections: null,
  }
}

const HEADER = '{"type":"session","version":3,"id":"s1","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/work/demo"}'

function readableSession(text: string): string {
  return [
    HEADER,
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', timestamp: 1, content: text },
    }),
  ].join('\n')
}

describe('sessionCacheKey', () => {
  it('separates the same session at different versions', () => {
    expect(sessionCacheKey('tok', 'm1')).not.toBe(sessionCacheKey('tok', 'm2'))
  })

  it('separates different sessions at the same version', () => {
    expect(sessionCacheKey('a', 'm1')).not.toBe(sessionCacheKey('b', 'm1'))
  })
})

describe('createSessionCache', () => {
  it('accounts for parsed structure in addition to retained text', () => {
    const content = readableSession('hello')
    const parsed = parseSessionJsonl(content, 'session.jsonl')

    expect(estimateCachedSessionBytes(content.length, parsed, null)).toBeGreaterThan(content.length * 2)
  })

  it('returns a remembered session and its parse', () => {
    const cache = createSessionCache()
    const content = readableSession('hello')
    const remembered = entry(content)
    cache.remember(remembered)

    const cached = cache.recall(sessionCacheKey(remembered.token, remembered.fileVersion))
    expect(cached?.parsed.header?.id).toBe('s1')
    expect(cached?.parsed).toBe(remembered.parsed)
  })

  it('misses an unknown key', () => {
    expect(createSessionCache().recall('nope')).toBeUndefined()
  })

  it('replaces an older version of the same token instead of spending cache capacity on both', () => {
    const cache = createSessionCache({ maxEntries: 3, maxBytes: 1_000_000 })
    const first = entry(readableSession('first'), 'child-token', 'v1')
    const latest = entry(readableSession('latest'), 'child-token', 'v2')
    const firstKey = sessionCacheKey(first.token, first.fileVersion)
    const latestKey = sessionCacheKey(latest.token, latest.fileVersion)

    cache.remember(first)
    cache.remember(latest)

    expect(cache.recall(firstKey)).toBeUndefined()
    expect(cache.recall(latestKey)).toBe(latest)
    expect(cache.entries).toBe(1)
    expect(cache.bytes).toBe(latest.estimatedBytes)
  })

  it('evicts the least recently used session when the entry count is reached', () => {
    const cache = createSessionCache({ maxEntries: 2, maxBytes: 1_000_000 })
    const a = entry(readableSession('a'), 'a')
    const b = entry(readableSession('b'), 'b')
    const c = entry(readableSession('c'), 'c')
    cache.remember(a)
    cache.remember(b)
    cache.recall(sessionCacheKey(a.token, a.fileVersion))
    cache.remember(c)

    expect(cache.recall(sessionCacheKey(b.token, b.fileVersion))).toBeUndefined()
    expect(cache.recall(sessionCacheKey(a.token, a.fileVersion))).toBeDefined()
    expect(cache.recall(sessionCacheKey(c.token, c.fileVersion))).toBeDefined()
    expect(cache.entries).toBe(2)
  })

  it('evicts by bytes so several large sessions cannot exceed the budget', () => {
    const a = entry(readableSession('a'.repeat(100)), 'a')
    const b = entry(readableSession('b'.repeat(100)), 'b')
    const c = entry(readableSession('c'.repeat(100)), 'c')
    const perEntry = a.estimatedBytes
    const cache = createSessionCache({ maxEntries: 10, maxBytes: perEntry * 2 + 1 })

    cache.remember(a)
    cache.remember(b)
    expect(cache.recall(sessionCacheKey(a.token, a.fileVersion))).toBeDefined()
    expect(cache.recall(sessionCacheKey(b.token, b.fileVersion))).toBeDefined()

    cache.remember(c)
    expect(cache.recall(sessionCacheKey(a.token, a.fileVersion))).toBeUndefined()
    expect(cache.recall(sessionCacheKey(b.token, b.fileVersion))).toBeDefined()
    expect(cache.recall(sessionCacheKey(c.token, c.fileVersion))).toBeDefined()
    expect(cache.bytes).toBeLessThanOrEqual(perEntry * 2 + 1)
  })

  it('drops an oversized session instead of flushing the rest', () => {
    const cache = createSessionCache({ maxEntries: 10, maxBytes: 1_000 })
    const small = entry(readableSession('x'.repeat(20)), 'small')
    const huge = entry(readableSession('y'.repeat(5_000)), 'huge')
    cache.remember(small)
    cache.remember(huge)

    expect(cache.recall(sessionCacheKey(huge.token, huge.fileVersion))).toBeUndefined()
    expect(cache.recall(sessionCacheKey(small.token, small.fileVersion))).toBe(small)
    expect(cache.bytes).toBe(small.estimatedBytes)
  })

  it('rejected newer versions invalidate an older cached version', () => {
    const tiny = createSessionCache({ maxEntries: 2, maxBytes: 1_000 })
    const previous = entry(readableSession('small'), 'oversized', 'm1')
    tiny.remember(previous)
    const oversized = entry(readableSession('x'.repeat(5_000)), 'oversized', 'v2')
    tiny.remember(oversized)
    expect(tiny.recall(sessionCacheKey(previous.token, previous.fileVersion))).toBeUndefined()
    expect(tiny.recall(sessionCacheKey(oversized.token, oversized.fileVersion))).toBeUndefined()
  })

  it('clears every entry and its accounting', () => {
    const cache = createSessionCache()
    cache.remember(entry(readableSession('a'), 'a'))
    cache.clear()
    expect(cache.entries).toBe(0)
    expect(cache.bytes).toBe(0)
  })
})
