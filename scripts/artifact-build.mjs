import { execFile } from 'node:child_process'
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { withProjectArtifactLock } from './project-artifact-lock.mjs'

const run = promisify(execFile)
const COMPONENTS = ['web', 'extension', 'standalone']
const MODES = {
  web: ['web'],
  extension: ['extension'],
  standalone: ['standalone'],
  pi: ['web', 'extension'],
  all: COMPONENTS,
}
const ENTRY_FILES = {
  web: 'index.html',
  extension: 'index.js',
  standalone: 'index.js',
}

async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function assertDirectoryNotSymlink(target) {
  let stats
  try {
    stats = await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  if (stats.isSymbolicLink()) throw new Error(`Refusing to publish artifacts through symbolic link: ${target}`)
  if (!stats.isDirectory()) throw new Error(`Artifact path is not a directory: ${target}`)
  return true
}

async function listFiles(root) {
  if (!await pathExists(root)) return []
  const files = []
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(absolute)
      else if (entry.isFile()) files.push(path.relative(root, absolute))
      else throw new Error(`Unexpected non-file artifact: ${absolute}`)
    }
  }
  await visit(root)
  return files
}

async function removeEmptyDirectories(root) {
  if (!await pathExists(root)) return
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) await visit(path.join(directory, entry.name))
    }
    if (directory !== root && (await readdir(directory)).length === 0) await rmdir(directory)
  }
  await visit(root)
}

export async function copyFileAtomically(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  try {
    await copyFile(source, temporary)
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function publishComponent(
  stageRoot,
  liveRoot,
  component,
  { publishFile = copyFileAtomically } = {},
) {
  const stageComponent = path.join(stageRoot, component)
  const liveComponent = path.join(liveRoot, component)
  const entryFile = ENTRY_FILES[component]
  if (!entryFile) throw new Error(`Unknown artifact component: ${component}`)

  await assertDirectoryNotSymlink(liveRoot)
  await assertDirectoryNotSymlink(liveComponent)

  const stagedFiles = await listFiles(stageComponent)
  if (!stagedFiles.includes(entryFile)) {
    throw new Error(`Built ${component} artifact is missing ${entryFile}`)
  }
  // Validate the complete live tree before writing anything. listFiles rejects
  // nested symlinks, so a compromised assets/fonts directory cannot redirect
  // atomic copies outside the project.
  const previousFiles = await listFiles(liveComponent)

  await mkdir(liveComponent, { recursive: true })
  for (const relative of stagedFiles) {
    if (relative === entryFile) continue
    await publishFile(path.join(stageComponent, relative), path.join(liveComponent, relative))
  }

  // 入口最后原子替换：提交前旧入口始终引用上一份完整产物。
  await publishFile(path.join(stageComponent, entryFile), path.join(liveComponent, entryFile))

  const currentFiles = new Set(stagedFiles)
  for (const relative of previousFiles) {
    if (!currentFiles.has(relative)) await rm(path.join(liveComponent, relative), { force: true })
  }
  await removeEmptyDirectories(liveComponent)
}

export async function assertPiArtifacts(root, { importExtension = true } = {}) {
  const extension = path.join(root, 'extension', 'index.js')
  const web = path.join(root, 'web', 'index.html')
  await access(extension)
  await access(web)
  if (!importExtension) return

  const url = pathToFileURL(extension)
  url.searchParams.set('health', `${process.pid}-${Date.now()}`)
  const loaded = await import(url.href)
  if (typeof loaded.default !== 'function') {
    throw new Error('Pi extension bundle does not export a default registration function')
  }
}

async function assertBuiltComponents(stageRoot, components) {
  if (components.includes('web')) await access(path.join(stageRoot, 'web', 'index.html'))
  if (components.includes('extension')) {
    const extension = path.join(stageRoot, 'extension', 'index.js')
    await access(extension)
    const url = pathToFileURL(extension)
    url.searchParams.set('health', `${process.pid}-${Date.now()}`)
    const loaded = await import(url.href)
    if (typeof loaded.default !== 'function') {
      throw new Error('Pi extension bundle does not export a default registration function')
    }
  }
  if (components.includes('standalone')) await access(path.join(stageRoot, 'standalone', 'index.js'))
}

const BUILD_SCRIPTS = {
  web: 'scripts/build-web.mjs',
  extension: 'scripts/build-extension.mjs',
  standalone: 'scripts/build-server.mjs',
}

async function defaultRunComponent(component, outputRoot, projectRoot) {
  await run(process.execPath, [path.join(projectRoot, BUILD_SCRIPTS[component])], {
    cwd: projectRoot,
    env: { ...process.env, PI_SESSION_VIEWER_OUTPUT_ROOT: outputRoot },
  })
}

export async function buildArtifacts(mode, {
  projectRoot = process.cwd(),
  runComponent = defaultRunComponent,
} = {}) {
  const components = MODES[mode]
  if (!components) throw new Error(`Unknown build mode: ${mode}`)

  return withProjectArtifactLock(projectRoot, async () => {
    const liveRoot = path.join(projectRoot, 'dist')
    const scratchParent = path.join(projectRoot, '.tmp')
    await mkdir(scratchParent, { recursive: true })
    const temporaryRoot = await mkdtemp(path.join(scratchParent, 'pi-session-viewer-build-'))
    const stageRoot = path.join(temporaryRoot, 'dist')
    await mkdir(stageRoot, { recursive: true })

    try {
      for (const component of components) {
        await runComponent(component, stageRoot, projectRoot)
      }

      await assertBuiltComponents(stageRoot, components)
      for (const component of components) {
        await publishComponent(stageRoot, liveRoot, component)
      }

      if (mode === 'all') {
        const keep = new Set(COMPONENTS)
        for (const entry of await readdir(liveRoot, { withFileTypes: true })) {
          if (!keep.has(entry.name)) await rm(path.join(liveRoot, entry.name), { recursive: true, force: true })
        }
      }
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true })
    }
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const mode = process.argv[2]
  await buildArtifacts(mode)
}
