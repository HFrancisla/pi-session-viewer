import type { Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

/** 由文件身份、变更时间、修改时间与大小构造只用于当前进程/API 的不透明版本标识。 */
export function fileVersionKey(stat: Stats): string {
  return [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join('\u0000')
}

/**
 * 读取 stat 时刻确定的文件前缀，而不是再次按路径读取一个可能已经变化的版本。
 * Pi 会追加写入 Session；固定读取长度可保证正文与用于缓存的文件版本一致。
 */
async function readSnapshotBytes(
  handle: FileHandle,
  size: number,
  limit = size,
): Promise<Buffer> {
  const length = Math.min(size, limit)
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError('Invalid file snapshot size.')
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
    if (bytesRead === 0) throw new Error('Session file changed while it was being read.')
    offset += bytesRead
  }
  return buffer
}

export async function readSnapshotText(
  handle: FileHandle,
  size: number,
  limit = size,
): Promise<string> {
  return (await readSnapshotBytes(handle, size, limit)).toString('utf8')
}
