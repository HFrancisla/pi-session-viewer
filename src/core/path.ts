// Pure path helpers shared across environments (Node.js and browser).
export function normalizePath(cwd?: string | null): string {
  if (!cwd) return ''
  const normalized = cwd.replace(/\\/g, '/')
  if (/^[a-zA-Z]:\/+$/u.test(normalized)) return `${normalized.slice(0, 2)}/`
  return normalized.replace(/\/+$/, '') || '/'
}
