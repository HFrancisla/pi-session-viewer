import { build, context } from 'esbuild'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAtomicEsbuildWatchPlugin } from './esbuild-watch-output.mjs'

export function createExtensionBuildOptions({
  watch = false,
  outputRoot = process.env.PI_SESSION_VIEWER_OUTPUT_ROOT ?? 'dist',
} = {}) {
  const outfile = path.resolve(outputRoot, 'extension/index.js')
  return {
    bundle: true,
    entryPoints: [path.resolve('src/extension/index.ts')],
    external: ['@earendil-works/pi-coding-agent'],
    format: 'esm',
    outfile,
    platform: 'node',
    target: 'node26',
    ...(watch ? {
      write: false,
      plugins: [createAtomicEsbuildWatchPlugin(outfile)],
    } : {}),
  }
}

export async function buildExtension({ watch = false } = {}) {
  const options = createExtensionBuildOptions({ watch })
  if (watch) {
    const watcher = await context(options)
    await watcher.watch()
    process.stdout.write('Watching extension bundle…\n')
    return
  }
  await build(options)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildExtension({ watch: process.argv.includes('--watch') })
}
