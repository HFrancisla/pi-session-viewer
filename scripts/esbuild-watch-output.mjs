import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function createAtomicEsbuildWatchPlugin(outfile) {
  return {
    name: 'pi-session-viewer-atomic-watch-output',
    setup(build) {
      build.onEnd(async (result) => {
        if (result.errors.length > 0) return
        const output = result.outputFiles?.find(file => path.resolve(file.path) === outfile)
        if (!output) throw new Error(`Successful extension watch build did not produce ${outfile}`)

        await mkdir(path.dirname(outfile), { recursive: true })
        const temporary = `${outfile}.${process.pid}.tmp`
        try {
          await writeFile(temporary, output.contents)
          await rename(temporary, outfile)
        } finally {
          await rm(temporary, { force: true })
        }
      })
    },
  }
}
