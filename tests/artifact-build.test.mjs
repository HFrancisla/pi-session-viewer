import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { buildArtifacts, publishComponent } from '../scripts/artifact-build.mjs'

const run = promisify(execFile)

async function exists(target) {
  try { await access(target); return true } catch { return false }
}

describe('Pi build artifact lifecycle', () => {
  it('clean 只删除测试产物，不删除 live dist', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-clean-'))
    try {
      await mkdir(path.join(root, 'dist', 'extension'), { recursive: true })
      await mkdir(path.join(root, '.tmp', 'stale-build'), { recursive: true })
      await mkdir(path.join(root, 'test-results'), { recursive: true })
      await mkdir(path.join(root, 'playwright-report'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'extension', 'index.js'), 'live')
      await writeFile(path.join(root, '.tmp', 'stale-build', 'artifact.txt'), 'stale')
      await writeFile(path.join(root, 'test-results', 'result.txt'), 'test')
      await writeFile(path.join(root, 'playwright-report', 'index.html'), 'report')

      await run(process.execPath, [path.resolve('scripts/clean.mjs')], { cwd: root })

      expect(await readFile(path.join(root, 'dist', 'extension', 'index.js'), 'utf8')).toBe('live')
      expect(await exists(path.join(root, '.tmp'))).toBe(false)
      expect(await exists(path.join(root, 'test-results'))).toBe(false)
      expect(await exists(path.join(root, 'playwright-report'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('staged build 失败时保留上一份 live dist', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-build-'))
    try {
      await mkdir(path.join(root, 'dist', 'extension'), { recursive: true })
      await mkdir(path.join(root, 'dist', 'web'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'extension', 'index.js'), 'old extension')
      await writeFile(path.join(root, 'dist', 'web', 'index.html'), 'old web')

      const runComponent = async (component, outputRoot) => {
        if (component === 'web') {
          await mkdir(path.join(outputRoot, 'web'), { recursive: true })
          await writeFile(path.join(outputRoot, 'web', 'index.html'), 'new web')
          return
        }
        throw new Error('synthetic extension build failure')
      }

      await expect(buildArtifacts('pi', { projectRoot: root, runComponent })).rejects.toThrow('synthetic extension build failure')
      expect(await readFile(path.join(root, 'dist', 'extension', 'index.js'), 'utf8')).toBe('old extension')
      expect(await readFile(path.join(root, 'dist', 'web', 'index.html'), 'utf8')).toBe('old web')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('组件提交失败时旧入口始终保留', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-atomic-publish-'))
    try {
      const liveRoot = path.join(root, 'dist')
      const stageRoot = path.join(root, 'stage')
      await mkdir(path.join(liveRoot, 'web', 'assets'), { recursive: true })
      await mkdir(path.join(stageRoot, 'web', 'assets'), { recursive: true })
      await writeFile(path.join(liveRoot, 'web', 'index.html'), 'old web')
      await writeFile(path.join(liveRoot, 'web', 'assets', 'old.js'), 'old asset')
      await writeFile(path.join(stageRoot, 'web', 'index.html'), 'new web')
      await writeFile(path.join(stageRoot, 'web', 'assets', 'new.js'), 'new asset')

      const publishFile = async () => {
        throw new Error('synthetic publish failure')
      }

      await expect(publishComponent(stageRoot, liveRoot, 'web', { publishFile }))
        .rejects.toThrow('synthetic publish failure')
      expect(await readFile(path.join(liveRoot, 'web', 'index.html'), 'utf8')).toBe('old web')
      expect(await readFile(path.join(liveRoot, 'web', 'assets', 'old.js'), 'utf8')).toBe('old asset')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('发布前拒绝 live 组件中的嵌套符号链接且不写入链接目标', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-publish-symlink-'))
    try {
      const liveRoot = path.join(root, 'dist')
      const stageRoot = path.join(root, 'stage')
      const external = path.join(root, 'external')
      await mkdir(path.join(liveRoot, 'web'), { recursive: true })
      await mkdir(path.join(stageRoot, 'web', 'assets'), { recursive: true })
      await mkdir(external, { recursive: true })
      await writeFile(path.join(liveRoot, 'web', 'index.html'), 'old web')
      await writeFile(path.join(external, 'keep.js'), 'external')
      await symlink(external, path.join(liveRoot, 'web', 'assets'), 'dir')
      await writeFile(path.join(stageRoot, 'web', 'index.html'), 'new web')
      await writeFile(path.join(stageRoot, 'web', 'assets', 'new.js'), 'new asset')

      await expect(publishComponent(stageRoot, liveRoot, 'web'))
        .rejects.toThrow('Unexpected non-file artifact')
      expect(await readFile(path.join(liveRoot, 'web', 'index.html'), 'utf8')).toBe('old web')
      expect(await readFile(path.join(external, 'keep.js'), 'utf8')).toBe('external')
      expect(await exists(path.join(external, 'new.js'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('单组件 staged build 只替换目标组件并保留其余 live 产物', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-partial-build-'))
    try {
      await mkdir(path.join(root, 'dist', 'extension'), { recursive: true })
      await mkdir(path.join(root, 'dist', 'web'), { recursive: true })
      await mkdir(path.join(root, 'dist', 'standalone'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'extension', 'index.js'), 'export default function extension() {}\n')
      await writeFile(path.join(root, 'dist', 'web', 'index.html'), 'old web')
      await writeFile(path.join(root, 'dist', 'standalone', 'index.js'), 'old standalone')

      const runComponent = async (component, outputRoot) => {
        expect(component).toBe('web')
        await mkdir(path.join(outputRoot, 'web'), { recursive: true })
        await writeFile(path.join(outputRoot, 'web', 'index.html'), 'new web')
      }

      await buildArtifacts('web', { projectRoot: root, runComponent })

      expect(await readFile(path.join(root, 'dist', 'web', 'index.html'), 'utf8')).toBe('new web')
      expect(await readFile(path.join(root, 'dist', 'extension', 'index.js'), 'utf8'))
        .toBe('export default function extension() {}\n')
      expect(await readFile(path.join(root, 'dist', 'standalone', 'index.js'), 'utf8')).toBe('old standalone')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('完整 staged build 不继承旧 dist 中的陈旧文件', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-full-build-'))
    try {
      await mkdir(path.join(root, 'dist'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'stale.txt'), 'stale')

      const runComponent = async (component, outputRoot) => {
        if (component === 'web') {
          await mkdir(path.join(outputRoot, 'web'), { recursive: true })
          await writeFile(path.join(outputRoot, 'web', 'index.html'), 'new web')
          return
        }
        await mkdir(path.join(outputRoot, component), { recursive: true })
        await writeFile(
          path.join(outputRoot, component, 'index.js'),
          component === 'extension' ? 'export default function extension() {}\n' : 'standalone',
        )
      }

      await buildArtifacts('all', { projectRoot: root, runComponent })

      expect(await exists(path.join(root, 'dist', 'stale.txt'))).toBe(false)
      expect(await readFile(path.join(root, 'dist', 'web', 'index.html'), 'utf8')).toBe('new web')
      expect(await readFile(path.join(root, 'dist', 'standalone', 'index.js'), 'utf8')).toBe('standalone')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('并发 artifact 操作被项目锁拒绝', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-build-lock-'))
    let release
    let entered
    let first
    const enteredBuild = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    try {
      first = buildArtifacts('web', {
        projectRoot: root,
        runComponent: async (_component, outputRoot) => {
          await mkdir(path.join(outputRoot, 'web'), { recursive: true })
          await writeFile(path.join(outputRoot, 'web', 'index.html'), 'first')
          entered()
          await gate
        },
      })
      await enteredBuild

      await expect(buildArtifacts('web', {
        projectRoot: root,
        runComponent: async () => {
          throw new Error('should not run')
        },
      })).rejects.toThrow('artifact operation is already running')

      release()
      await first
    } finally {
      release?.()
      await first?.catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  })

})

describe('check-pi-artifacts', () => {
  it('bundle 可导入但未注册 /session-viewer 时明确失败', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pi-viewer-check-'))
    try {
      await mkdir(path.join(root, 'dist', 'extension'), { recursive: true })
      await mkdir(path.join(root, 'dist', 'web'), { recursive: true })
      await writeFile(path.join(root, 'dist', 'extension', 'index.js'), 'export default function extension() {}\n')
      await writeFile(path.join(root, 'dist', 'web', 'index.html'), '<!doctype html>')

      await expect(run(process.execPath, [path.resolve('scripts/check-pi-artifacts.mjs')], { cwd: root }))
        .rejects.toMatchObject({ stderr: expect.stringContaining('/session-viewer was not registered') })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
