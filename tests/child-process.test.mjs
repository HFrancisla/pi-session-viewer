import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { terminateChild, waitForStdoutLine } from '../scripts/child-process.mjs'

class FakeChild extends EventEmitter {
  exitCode = null
  signalCode = null
  signals = []

  constructor(ignoreTerm = false) {
    super()
    this.ignoreTerm = ignoreTerm
  }

  kill(signal) {
    this.signals.push(signal)
    if (signal === 'SIGTERM' && this.ignoreTerm) return true
    queueMicrotask(() => {
      this.signalCode = signal
      this.emit('exit', null, signal)
    })
    return true
  }
}

class FakePipedChild extends FakeChild {
  stdout = new EventEmitter()
}

describe('waitForStdoutLine', () => {
  it('识别跨 chunk 的启动行并清理监听器', async () => {
    const child = new FakePipedChild()
    const line = waitForStdoutLine(child, value => value.includes('ready: http://127.0.0.1:'))
    child.stdout.emit('data', 'starting\nready: http://127.')
    child.stdout.emit('data', '0.0.1:1234/#token\n')

    await expect(line).resolves.toBe('ready: http://127.0.0.1:1234/#token')
    expect(child.stdout.listenerCount('data')).toBe(0)
    expect(child.listenerCount('error')).toBe(0)
    expect(child.listenerCount('exit')).toBe(0)
  })

  it('子进程在目标输出前退出时明确失败', async () => {
    const child = new FakePipedChild()
    const line = waitForStdoutLine(child, value => value.includes('ready'))
    child.exitCode = 1
    child.emit('exit', 1)

    await expect(line).rejects.toThrow('exited before expected startup output')
  })

  it('启动输出等待有明确超时并清理监听器', async () => {
    const child = new FakePipedChild()
    const line = waitForStdoutLine(child, value => value.includes('ready'), { timeoutMs: 5 })

    await expect(line).rejects.toThrow('Timed out after 5ms')
    expect(child.stdout.listenerCount('data')).toBe(0)
    expect(child.listenerCount('error')).toBe(0)
    expect(child.listenerCount('exit')).toBe(0)
  })

  it('限制等待阶段累计的启动输出', async () => {
    const child = new FakePipedChild()
    const line = waitForStdoutLine(child, value => value.includes('ready'), { maxOutputBytes: 8 })
    child.stdout.emit('data', '123456789')

    await expect(line).rejects.toThrow('startup output exceeded 8 bytes')
  })
})

describe('terminateChild', () => {
  it('waits for graceful termination', async () => {
    const child = new FakeChild()
    await terminateChild(child, 5)
    expect(child.signals).toEqual(['SIGTERM'])
  })

  it('force-kills a child that ignores SIGTERM', async () => {
    const child = new FakeChild(true)
    await terminateChild(child, 1)
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
})
