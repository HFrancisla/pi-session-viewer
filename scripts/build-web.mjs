import path from 'node:path'
import { build } from 'vite'
import { createPruneStaleWatchAssetsPlugin } from './vite-watch-assets.mjs'

const watch = process.argv.includes('--watch')
const outputRoot = process.env.PI_SESSION_VIEWER_OUTPUT_ROOT
  ? path.resolve(process.env.PI_SESSION_VIEWER_OUTPUT_ROOT)
  : path.resolve('dist')
const webOutputRoot = path.join(outputRoot, 'web')

await build({
  plugins: watch ? [createPruneStaleWatchAssetsPlugin(webOutputRoot)] : [],
  build: {
    outDir: webOutputRoot,
    license: { fileName: 'licenses.md' },
    // Watch 模式保留上一份可用资产，避免重建开始时先清空 live Web 目录。
    emptyOutDir: !watch,
    watch: watch ? {} : null,
  },
})

if (watch) process.stdout.write('Watching packaged Web assets…\n')
