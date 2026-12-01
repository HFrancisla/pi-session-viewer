import { existsSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const PI_PACKAGE_NAME = '@earendil-works/pi-coding-agent'

interface PiPackageManifest {
  name?: string
  version?: string
  exports?: Record<string, unknown>
}

interface PiPackageRuntime {
  directory: string
  manifest: PiPackageManifest
}

let cachedRuntime: PiPackageRuntime | null | undefined

function packageRuntimeAt(packageDir: string): PiPackageRuntime | undefined {
  const file = path.join(packageDir, 'package.json')
  if (!existsSync(file)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as PiPackageManifest
    return manifest.name === PI_PACKAGE_NAME ? { directory: packageDir, manifest } : undefined
  } catch {
    return undefined
  }
}

/**
 * Locates the host Pi package from process entry/cwd ancestors without relying on
 * CommonJS resolution. Checking each ancestor's node_modules also covers a
 * standalone viewer installed beside Pi as an npm peer.
 */
function runtimeFromAncestors(start: string): PiPackageRuntime | undefined {
  let directory = path.resolve(start)
  while (true) {
    const runtime = packageRuntimeAt(directory)
      ?? packageRuntimeAt(path.join(directory, 'node_modules', ...PI_PACKAGE_NAME.split('/')))
    if (runtime) return runtime

    const parent = path.dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

function resolvePiRuntime(): PiPackageRuntime | undefined {
  if (cachedRuntime !== undefined) return cachedRuntime ?? undefined

  const searchRoots: string[] = []
  const entry = process.argv[1]
  if (entry) {
    try {
      searchRoots.push(path.dirname(realpathSync(entry)))
    } catch {
      // The unresolved entry path remains useful when the file no longer exists.
    }
    searchRoots.push(path.dirname(path.resolve(entry)))
  }
  searchRoots.push(process.cwd())

  for (const root of new Set(searchRoots)) {
    const runtime = runtimeFromAncestors(root)
    if (runtime) {
      cachedRuntime = runtime
      return runtime
    }
  }

  cachedRuntime = null
  return undefined
}

export function resolvePiVersion(): string | undefined {
  return resolvePiRuntime()?.manifest.version
}

/** 测试隔离：合成 Pi 包场景需要重置进程级探测缓存。 */
export function resetPiRuntimeCache(): void {
  cachedRuntime = undefined
}

/**
 * 从当前宿主 Pi 安装中加载公开包根。
 *
 * Viewer 可能安装在 Pi 自身 `node_modules` 之外，因此扩展 bundle 中的裸包
 * 导入不一定能解析到宿主。定位宿主包后，只按其根 `exports` 声明加载公开
 * 入口，不再硬编码私有 `dist/**` 模块。找不到包或所需公开 API 时返回
 * `undefined`，调用方必须降级为未知状态，不能自行猜测。
 */
export async function importPiPackageRoot<T>(isValid: (module: unknown) => module is T): Promise<T | undefined> {
  const runtime = resolvePiRuntime()
  if (!runtime) return undefined
  const { directory, manifest } = runtime
  const rootExport = manifest.exports?.['.']
  const relativePath = typeof rootExport === 'string'
    ? rootExport
    : rootExport && typeof rootExport === 'object' && !Array.isArray(rootExport)
      ? (rootExport as Record<string, unknown>).import ?? (rootExport as Record<string, unknown>).default
      : undefined
  if (typeof relativePath !== 'string' || !relativePath.startsWith('./')) return undefined

  const target = path.resolve(directory, relativePath)
  if (target !== directory && !target.startsWith(`${directory}${path.sep}`)) return undefined
  if (!existsSync(target)) return undefined
  try {
    const loaded: unknown = await import(pathToFileURL(target).href)
    return isValid(loaded) ? loaded : undefined
  } catch {
    return undefined
  }
}
