import { appendFile, mkdtemp, open, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fileVersionKey, readSnapshotText } from './file-snapshot'

const directories: string[] = []

afterEach(async () => {
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
})

async function temporaryFile(content: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-snapshot-'))
  directories.push(directory)
  const file = path.join(directory, 'session.jsonl')
  await writeFile(file, content)
  return file
}

describe('file snapshot helpers', () => {
  it('keeps content pinned to the stat version when the session is appended afterward', async () => {
    const original = 'first line\n'
    const file = await temporaryFile(original)
    const handle = await open(file, 'r')
    try {
      const stat = await handle.stat()
      const version = fileVersionKey(stat)
      await appendFile(file, 'later line\n')

      expect(await readSnapshotText(handle, stat.size)).toBe(original)
      expect(fileVersionKey(await handle.stat())).not.toBe(version)
    } finally {
      await handle.close()
    }
  })

  it('fails instead of pairing a stale stat with a truncated body', async () => {
    const file = await temporaryFile('complete content\n')
    const handle = await open(file, 'r')
    try {
      const stat = await handle.stat()
      await truncate(file, 3)

      await expect(readSnapshotText(handle, stat.size)).rejects.toThrow('Session file changed while it was being read.')
    } finally {
      await handle.close()
    }
  })

  it('changes the version when same-size content is overwritten with the original mtime restored', async () => {
    const file = await temporaryFile('alpha\n')
    const fixedTime = new Date('2026-01-01T00:00:00.000Z')
    await utimes(file, fixedTime, fixedTime)
    const handle = await open(file, 'r')
    try {
      const before = await handle.stat()
      const version = fileVersionKey(before)
      await writeFile(file, 'bravo\n')
      await utimes(file, fixedTime, fixedTime)
      const after = await handle.stat()

      expect(after.size).toBe(before.size)
      expect(after.mtimeMs).toBe(before.mtimeMs)
      expect(fileVersionKey(after)).not.toBe(version)
    } finally {
      await handle.close()
    }
  })
})
