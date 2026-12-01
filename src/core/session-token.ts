// Isomorphic session token encode/decode supporting Node.js and Browser environments.
export function encodeSessionToken(relativePath: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(relativePath, 'utf8').toString('base64url')
  }
  const bytes = new TextEncoder().encode(relativePath)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodeSessionToken(token: string): string {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token) || token.length % 4 === 1) {
    throw new Error('Invalid session token.')
  }
  let decoded: string
  if (typeof Buffer !== 'undefined') {
    decoded = Buffer.from(token, 'base64url').toString('utf8')
  } else {
    let base64 = token.replace(/-/g, '+').replace(/_/g, '/')
    while (base64.length % 4) {
      base64 += '='
    }
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    decoded = new TextDecoder().decode(bytes)
  }

  if (encodeSessionToken(decoded) !== token) {
    throw new Error('Invalid session token.')
  }
  return decoded
}
