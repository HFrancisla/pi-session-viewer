import { describe, expect, it } from 'vitest'
import { consumeAccessToken, type TokenStorage } from '../src/web/session-auth'

function storage(initial: Record<string, string> = {}): TokenStorage {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

describe('session viewer access token', () => {
  it('stores a fragment token in session storage and clears it from the address', () => {
    const values = storage()
    let cleared = false

    const token = consumeAccessToken('#token=secret-token', values, () => { cleared = true })

    expect(token).toBe('secret-token')
    expect(values.getItem('pi-session-viewer.access-token')).toBe('secret-token')
    expect(cleared).toBe(true)
  })

  it('clears a stale cwd override when a fresh panel URL uses the server cwd', () => {
    const values = storage({
      'pi-session-viewer.access-token': 'old-token',
      'pi-session-viewer.initial-cwd': '/workspace/old-project',
    })

    const token = consumeAccessToken('#token=fresh-token', values, () => {})

    expect(token).toBe('fresh-token')
    expect(values.getItem('pi-session-viewer.access-token')).toBe('fresh-token')
    expect(values.getItem('pi-session-viewer.initial-cwd')).toBe(null)
  })

  it('keeps the cwd override coupled to the fresh panel token when one is provided', () => {
    const values = storage({
      'pi-session-viewer.initial-cwd': '/workspace/old-project',
    })

    consumeAccessToken('#token=fresh-token&cwd=%2Fworkspace%2Fnew-project', values, () => {})

    expect(values.getItem('pi-session-viewer.initial-cwd')).toBe('/workspace/new-project')
  })
})
