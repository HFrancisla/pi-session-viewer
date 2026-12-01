import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { importPiPackageRoot, resetPiRuntimeCache, resolvePiVersion } from './pi-runtime'

const originalEntry = process.argv[1]
let temporaryRoot: string | undefined

afterEach(async () => {
  resetPiRuntimeCache()
  if (originalEntry === undefined) delete process.argv[1]
  else process.argv[1] = originalEntry
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true })
    temporaryRoot = undefined
  }
})

async function createFakePiPackage(manifest: Record<string, unknown>): Promise<string> {
  temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-runtime-'))
  const packageDir = path.join(temporaryRoot, 'pi-coding-agent')
  await mkdir(path.join(packageDir, 'bin'), { recursive: true })
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent',
    version: '9.8.7',
    ...manifest,
  }))
  process.argv[1] = path.join(packageDir, 'bin', 'pi.js')
  return packageDir
}

describe('Pi runtime loading', () => {
  it('loads the public package root declared by exports', async () => {
    const packageDir = await createFakePiPackage({
      exports: { '.': { import: './public-entry.mjs' } },
    })
    await writeFile(path.join(packageDir, 'public-entry.mjs'), 'export const marker = "public-root"\n')

    const loaded = await importPiPackageRoot<{ marker: string }>(
      (module): module is { marker: string } =>
        typeof module === 'object' && module !== null && (module as { marker?: unknown }).marker === 'public-root',
    )

    expect(loaded?.marker).toBe('public-root')
    expect(resolvePiVersion()).toBe('9.8.7')
  })

  it('finds Pi when the standalone viewer and peer package are sibling installs', async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-peer-'))
    const packageDir = path.join(temporaryRoot, 'node_modules', '@earendil-works', 'pi-coding-agent')
    const viewerEntry = path.join(temporaryRoot, 'node_modules', '@hfrancisla', 'pi-session-viewer', 'dist', 'standalone', 'index.js')
    await mkdir(packageDir, { recursive: true })
    await mkdir(path.dirname(viewerEntry), { recursive: true })
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: '9.8.7',
      exports: { '.': { import: './public-entry.mjs' } },
    }))
    await writeFile(path.join(packageDir, 'public-entry.mjs'), 'export const marker = "peer-root"\n')
    await writeFile(viewerEntry, '')
    process.argv[1] = viewerEntry

    const loaded = await importPiPackageRoot<{ marker: string }>(
      (module): module is { marker: string } =>
        typeof module === 'object' && module !== null && (module as { marker?: unknown }).marker === 'peer-root',
    )

    expect(loaded?.marker).toBe('peer-root')
    expect(resolvePiVersion()).toBe('9.8.7')
  })

  it('does not fall back to private dist modules when the package root is not exported', async () => {
    const packageDir = await createFakePiPackage({})
    await mkdir(path.join(packageDir, 'dist', 'core'), { recursive: true })
    await writeFile(path.join(packageDir, 'dist', 'core', 'session-manager.js'), 'export const marker = "private"\n')

    const loaded = await importPiPackageRoot<Record<string, unknown>>(
      (module): module is Record<string, unknown> => typeof module === 'object' && module !== null,
    )

    expect(loaded).toBeUndefined()
  })

  it('caches the resolved host package metadata for the process lifetime', async () => {
    const packageDir = await createFakePiPackage({})

    expect(resolvePiVersion()).toBe('9.8.7')
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: '9.8.8',
    }))
    expect(resolvePiVersion()).toBe('9.8.7')

    resetPiRuntimeCache()
    expect(resolvePiVersion()).toBe('9.8.8')
  })
})
