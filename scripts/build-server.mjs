import { build } from 'esbuild'
import path from 'node:path'

await build({
  bundle: true,
  entryPoints: [path.resolve('src/server/standalone.ts')],
  external: [],
  format: 'esm',
  outfile: path.resolve(process.env.PI_SESSION_VIEWER_OUTPUT_ROOT ?? 'dist', 'standalone/index.js'),
  platform: 'node',
  target: 'node26',
})
