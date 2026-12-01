import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import { createServerController } from '../src/extension/server-controller'
import type { SessionHttpServer } from '../src/server/http-server'

describe('session viewer server controller', () => {
  it('shares one in-flight start and reuses the same running panel', async () => {
    let startCount = 0
    const opened: string[] = []
    const fakeServer: SessionHttpServer = {
      token: 'f'.repeat(64),
      url: 'http://127.0.0.1:43123',
      close: async () => {},
    }
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      version: '0.1.0',
      createToken: () => 'f'.repeat(64),
      openBrowser: async (url) => { opened.push(url) },
      startServer: async () => {
        startCount += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        return fakeServer
      },
    })

    const [first, second] = await Promise.all([
      controller.start('/tmp/pi-sessions'),
      controller.start('/tmp/pi-sessions'),
    ])

    expect(startCount).toBe(1)
    expect(first).toBe(second)
    expect(first.url).toBe('http://127.0.0.1:43123/#token=' + 'f'.repeat(64))
    expect(opened).toEqual([first.url])
  })

  it('omits the server current cwd from the link but keeps later cwd overrides', async () => {
    const token = 'c'.repeat(43)
    let serverCwd: string | undefined
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      createToken: () => token,
      startServer: async (options) => {
        serverCwd = options.currentCwd
        return {
          token,
          url: 'http://127.0.0.1:43127',
          close: async () => {},
        }
      },
    })

    const first = await controller.start('/tmp/pi-sessions', '/workspace/first')
    const second = await controller.start('/tmp/pi-sessions', '/workspace/second')

    expect(serverCwd).toBe('/workspace/first')
    expect(first.url).toBe(`http://127.0.0.1:43127/#token=${token}`)
    expect(second.url).toBe(`http://127.0.0.1:43127/#token=${token}&cwd=%2Fworkspace%2Fsecond`)
    expect(controller.getPanel('/workspace/third')?.url).toBe(
      `http://127.0.0.1:43127/#token=${token}&cwd=%2Fworkspace%2Fthird`,
    )
  })

  it('keeps a cwd override when a concurrent start changes project during startup', async () => {
    const token = 'd'.repeat(43)
    let finishStart: ((server: SessionHttpServer) => void) | undefined
    let serverCwd: string | undefined
    const startup = new Promise<SessionHttpServer>((resolve) => { finishStart = resolve })
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      createToken: () => token,
      startServer: async (options) => {
        serverCwd = options.currentCwd
        return startup
      },
    })

    const firstStart = controller.start('/tmp/pi-sessions', '/workspace/first')
    const secondStart = controller.start('/tmp/pi-sessions', '/workspace/second')
    assert.ok(finishStart, 'expected server startup to initialize its resolver')
    finishStart({
      token,
      url: 'http://127.0.0.1:43128',
      close: async () => {},
    })
    const [first, second] = await Promise.all([firstStart, secondStart])

    expect(serverCwd).toBe('/workspace/first')
    expect(first.url).toBe(`http://127.0.0.1:43128/#token=${token}&cwd=%2Fworkspace%2Fsecond`)
    expect(second).toBe(first)
  })


  it('restarts on the exact runtime session directory when Pi changes storage root', async () => {
    const roots: string[] = []
    let closeCount = 0
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async (options) => {
        roots.push(options.sessionRoot)
        return {
          token: options.token,
          url: 'http://127.0.0.1:43129', close: async () => { closeCount += 1 },
        }
      },
    })

    await controller.start('/runtime/one', '/workspace/demo')
    await controller.start('/runtime/two', '/workspace/demo')

    expect(roots).toEqual(['/runtime/one', '/runtime/two'])
    expect(closeCount).toBe(1)
  })

  it('serializes concurrent storage-root changes without leaking listeners', async () => {
    const starts: string[] = []
    const closes: string[] = []
    let activeServers = 0
    let maxActiveServers = 0
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async (options) => {
        starts.push(options.sessionRoot)
        activeServers += 1
        maxActiveServers = Math.max(maxActiveServers, activeServers)
        return {
          token: options.token,
          url: `http://127.0.0.1:${43130 + starts.length}`,
          close: async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
            closes.push(options.sessionRoot)
            activeServers -= 1
          },
        }
      },
    })

    await controller.start('/runtime/one', '/workspace/demo')
    const second = controller.start('/runtime/two', '/workspace/demo')
    const third = controller.start('/runtime/three', '/workspace/demo')
    await Promise.all([second, third])

    expect(starts).toEqual(['/runtime/one', '/runtime/two', '/runtime/three'])
    expect(closes).toEqual(['/runtime/one', '/runtime/two'])
    expect(maxActiveServers).toBe(1)
    expect(activeServers).toBe(1)

    await controller.stop()
    expect(closes).toEqual(['/runtime/one', '/runtime/two', '/runtime/three'])
    expect(activeServers).toBe(0)
  })

  it('does not coalesce a start request across an intervening stop', async () => {
    const starts: number[] = []
    const closes: number[] = []
    let releaseFirstStart: (() => void) | undefined
    const firstStartGate = new Promise<void>((resolve) => {
      releaseFirstStart = resolve
    })
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async (options) => {
        const instance = starts.length + 1
        starts.push(instance)
        if (instance === 1) await firstStartGate
        return {
          token: options.token,
          url: `http://127.0.0.1:${43130 + instance}`,
          close: async () => { closes.push(instance) },
        }
      },
    })

    const first = controller.start('/runtime/one', '/workspace/demo')
    const stop = controller.stop()
    const second = controller.start('/runtime/one', '/workspace/demo')
    releaseFirstStart?.()

    const [firstPanel, , secondPanel] = await Promise.all([first, stop, second])
    expect(firstPanel.url).toMatch(/^http:\/\/127\.0\.0\.1:43131\/#token=/)
    expect(secondPanel.url).toMatch(/^http:\/\/127\.0\.0\.1:43132\/#token=/)
    expect(starts).toEqual([1, 2])
    expect(closes).toEqual([1])

    await controller.stop()
    expect(closes).toEqual([1, 2])
  })

  it('closes the running listener once and makes repeated stops harmless', async () => {
    let closeCount = 0
    const fakeServer: SessionHttpServer = {
      token: '1'.repeat(64),
      url: 'http://127.0.0.1:43124',
      close: async () => { closeCount += 1 },
    }
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async () => fakeServer,
    })

    await controller.start('/tmp/pi-sessions')
    await Promise.all([controller.stop(), controller.stop(), controller.stop()])

    expect(closeCount).toBe(1)
    expect(controller.getPanel()).toBeUndefined()
    await expect(controller.stop()).resolves.toBeUndefined()
  })

  it('creates a fresh 256-bit access token for each server instance', async () => {
    const tokens: string[] = []
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async (options) => {
        tokens.push(options.token)
        return {
          token: options.token,
          url: 'http://127.0.0.1:43125',
          close: async () => {},
        }
      },
    })

    await controller.start('/tmp/pi-sessions')
    await controller.stop()
    await controller.start('/tmp/pi-sessions')

    expect(tokens[0]).toHaveLength(43)
    expect(tokens[1]).toHaveLength(43)
    expect(tokens[0]).not.toBe(tokens[1])
  })

  it('returns to stopped after a failed start so a later start can recover', async () => {
    let attempts = 0
    const controller = createServerController({
      webRoot: '/tmp/pi-web',
      startServer: async (options) => {
        attempts += 1
        if (attempts === 1) throw new Error('port unavailable')
        return {
          token: options.token,
          url: 'http://127.0.0.1:43126',
          close: async () => {},
        }
      },
    })

    await expect(controller.start('/tmp/pi-sessions')).rejects.toThrow('port unavailable')
    expect(controller.getPanel()).toBeUndefined()
    await expect(controller.start('/tmp/pi-sessions')).resolves.toMatchObject({
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:43126\/#token=/),
    })
    expect(attempts).toBe(2)
  })
})
