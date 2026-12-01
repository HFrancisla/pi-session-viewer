import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPruneStaleWatchAssetsPlugin } from '../scripts/vite-watch-assets.mjs'

let temporaryRoot

afterEach(async () => {
  if (!temporaryRoot) return
  await rm(temporaryRoot, { recursive: true, force: true })
  temporaryRoot = undefined
})

describe('createPruneStaleWatchAssetsPlugin', () => {
  it('removes only stale asset files after a successful bundle write', async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-watch-assets-'))
    const assets = path.join(temporaryRoot, 'assets')
    const nested = path.join(assets, 'fonts')
    await mkdir(nested, { recursive: true })
    await Promise.all([
      writeFile(path.join(assets, 'current.js'), 'current'),
      writeFile(path.join(assets, 'stale.js'), 'stale'),
      writeFile(path.join(nested, 'current.woff2'), 'current font'),
      writeFile(path.join(nested, 'stale.woff2'), 'stale font'),
    ])

    const plugin = createPruneStaleWatchAssetsPlugin(temporaryRoot)
    await plugin.writeBundle({}, {
      'assets/current.js': {},
      'assets/fonts/current.woff2': {},
    })

    expect(await readFile(path.join(assets, 'current.js'), 'utf8')).toBe('current')
    expect(await readFile(path.join(nested, 'current.woff2'), 'utf8')).toBe('current font')
    await assert.rejects(readFile(path.join(assets, 'stale.js')), { code: 'ENOENT' })
    await assert.rejects(readFile(path.join(nested, 'stale.woff2')), { code: 'ENOENT' })
  })

  it('does nothing when the assets directory does not exist yet', async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-watch-assets-'))
    const plugin = createPruneStaleWatchAssetsPlugin(temporaryRoot)

    await expect(plugin.writeBundle({}, {})).resolves.toBeUndefined()
  })

  it('refuses to prune through a symbolic-link assets directory', async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-watch-assets-'))
    const webRoot = path.join(temporaryRoot, 'web')
    const external = path.join(temporaryRoot, 'external')
    await Promise.all([
      mkdir(webRoot, { recursive: true }),
      mkdir(external, { recursive: true }),
    ])
    await writeFile(path.join(external, 'keep.js'), 'external')
    await symlink(external, path.join(webRoot, 'assets'), 'dir')

    const plugin = createPruneStaleWatchAssetsPlugin(webRoot)
    await expect(plugin.writeBundle({}, {})).rejects.toThrow('Refusing to prune assets through symbolic link')
    expect(await readFile(path.join(external, 'keep.js'), 'utf8')).toBe('external')
  })
})
