const ACCESS_TOKEN_STORAGE_KEY = 'pi-session-viewer.access-token'
const INITIAL_CWD_STORAGE_KEY = 'pi-session-viewer.initial-cwd'

export interface TokenStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export function consumeAccessToken(hash: string, storage: TokenStorage, clearAddress: () => void): string | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  const token = params.get('token')?.trim()
  const cwd = params.get('cwd')?.trim()
  if (token) {
    if (cwd) storage.setItem(INITIAL_CWD_STORAGE_KEY, cwd)
    else storage.removeItem(INITIAL_CWD_STORAGE_KEY)
    storage.setItem(ACCESS_TOKEN_STORAGE_KEY, token)
    clearAddress()
    return token
  }
  if (cwd) {
    storage.setItem(INITIAL_CWD_STORAGE_KEY, cwd)
    clearAddress()
  }
  return storage.getItem(ACCESS_TOKEN_STORAGE_KEY)
}

export function browserAccessToken(): string | null {
  if (typeof window === 'undefined') return null
  return consumeAccessToken(
    window.location.hash,
    window.sessionStorage,
    () => window.history.replaceState(null, document.title, `${window.location.pathname}${window.location.search}`),
  )
}

export function browserInitialCwd(): string | null {
  if (typeof window === 'undefined') return null
  return window.sessionStorage.getItem(INITIAL_CWD_STORAGE_KEY)
}
