import { EventEmitter } from 'node:events'
import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runDevPi } from '../scripts/dev-pi.mjs'

class FakeChild extends EventEmitter {}

function writable() {
  return { write: vi.fn() }
}

describe('dev:pi orchestration', () => {
  it('does not start watchers when the staged Pi build fails', async () => {
    const runCommand = vi.fn().mockRejectedValue(new Error('build failed'))
    const spawnWatcher = vi.fn()

    await expect(runDevPi({
      runCommand,
      spawnWatcher,
      stdout: writable(),
      stderr: writable(),
      signalTarget: new EventEmitter(),
    })).rejects.toThrow('build failed')

    expect(runCommand).toHaveBeenCalledTimes(1)
    expect(runCommand).toHaveBeenCalledWith(['run', 'build:pi'])
    expect(spawnWatcher).not.toHaveBeenCalled()
  })

  it('runs build and check before watchers, then stops both when one exits', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-dev-pi-'))
    const order = []
    const spawned = []
    const runCommand = vi.fn(async (args) => { order.push(args[1]) })
    const spawnWatcher = vi.fn((args) => {
      order.push(args[1])
      const child = new FakeChild()
      spawned.push(child)
      return child
    })
    const stopChild = vi.fn(async () => {})
    try {
      const running = runDevPi({
        cwd,
        runCommand,
        spawnWatcher,
        stopChild,
        stdout: writable(),
        stderr: writable(),
        signalTarget: new EventEmitter(),
      })

      await vi.waitFor(() => expect(spawned).toHaveLength(2))
      expect(order).toEqual(['build:pi', 'check:pi', 'dev:pi:extension', 'dev:pi:web'])
      await expect(access(path.join(cwd, '.pi-session-viewer.lock'))).resolves.toBeUndefined()

      spawned[0].emit('exit', 2, null)

      await expect(running).resolves.toBe(2)
      expect(stopChild).toHaveBeenCalledTimes(2)
      expect(stopChild).toHaveBeenCalledWith(spawned[0])
      expect(stopChild).toHaveBeenCalledWith(spawned[1])
      await expect(access(path.join(cwd, '.pi-session-viewer.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
