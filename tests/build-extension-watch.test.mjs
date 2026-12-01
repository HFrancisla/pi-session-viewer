import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExtensionBuildOptions } from '../scripts/build-extension.mjs'
import { createAtomicEsbuildWatchPlugin } from '../scripts/esbuild-watch-output.mjs'

let temporaryRoot

afterEach(async () => {
  if (!temporaryRoot) return
  await rm(temporaryRoot, { recursive: true, force: true })
  temporaryRoot = undefined
})

describe('extension watch output', () => {
  it('disables esbuild direct writes in watch mode', () => {
    const options = createExtensionBuildOptions({ watch: true, outputRoot: '/tmp/pi-session-viewer-test' })
    expect(options.write).toBe(false)
    expect(options.plugins).toHaveLength(1)
  })

  it('publishes only successful watch output and preserves the previous live bundle on failure', async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-extension-watch-'))
    const outfile = path.join(temporaryRoot, 'extension', 'index.js')
    await mkdir(path.dirname(outfile), { recursive: true })
    await writeFile(outfile, 'old bundle')

    let onEnd
    createAtomicEsbuildWatchPlugin(outfile).setup({
      onEnd(callback) {
        onEnd = callback
      },
    })
    expect(onEnd).toBeTypeOf('function')

    await onEnd({ errors: [{}], outputFiles: [] })
    expect(await readFile(outfile, 'utf8')).toBe('old bundle')

    await onEnd({
      errors: [],
      outputFiles: [{ path: outfile, contents: Buffer.from('new bundle') }],
    })
    expect(await readFile(outfile, 'utf8')).toBe('new bundle')
  })
})
