const PORT_ERROR = 'PORT must be a decimal integer between 0 and 65535.'

export function parseServerPort(value: string | undefined, fallback: number): number {
  const raw = value ?? String(fallback)
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) throw new RangeError(PORT_ERROR)

  const port = Number(raw)
  if (!Number.isSafeInteger(port) || port > 65_535) throw new RangeError(PORT_ERROR)
  return port
}
