import { lstat, readdir, rm } from 'node:fs/promises'
import path from 'node:path'

async function assertDirectoryIsNotSymlink(directory) {
  try {
    const stats = await lstat(directory)
    if (stats.isSymbolicLink()) throw new Error(`Refusing to prune assets through symbolic link: ${directory}`)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return
    throw error
  }
}

async function pruneDirectory(directory, outputRoot, currentFiles) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return
    throw error
  }

  await Promise.all(entries.map(async (entry) => {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      await pruneDirectory(absolute, outputRoot, currentFiles)
      return
    }

    const relative = path.relative(outputRoot, absolute).split(path.sep).join('/')
    if (!currentFiles.has(relative)) await rm(absolute, { force: true })
  }))
}

/**
 * Watch 重建成功后再清除上一版哈希资产。失败的重建不会进入 writeBundle，
 * 因而 live dist 始终保留最近一次完整可用的 Web 产物。
 */
export function createPruneStaleWatchAssetsPlugin(outputRoot) {
  return {
    name: 'pi-session-viewer-prune-stale-watch-assets',
    async writeBundle(_options, bundle) {
      await assertDirectoryIsNotSymlink(path.dirname(outputRoot))
      await assertDirectoryIsNotSymlink(outputRoot)
      await assertDirectoryIsNotSymlink(path.join(outputRoot, 'assets'))
      await pruneDirectory(
        path.join(outputRoot, 'assets'),
        outputRoot,
        new Set(Object.keys(bundle)),
      )
    },
  }
}
