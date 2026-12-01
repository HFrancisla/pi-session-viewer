import { execFile, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { terminateChild } from './child-process.mjs'
import { withProjectArtifactLock } from './project-artifact-lock.mjs'

const exec = promisify(execFile)
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'

export async function runDevPi({
  cwd = process.cwd(),
  runCommand = (args) => exec(npmCommand, args, { cwd }),
  spawnWatcher = (args) => spawn(npmCommand, args, { stdio: 'inherit', cwd }),
  stopChild = terminateChild,
  stdout = process.stdout,
  stderr = process.stderr,
  signalTarget = process,
} = {}) {
  // Watcher 启动前先建立并验证一份完整可加载的 Pi 产物；失败时不启动 watcher。
  await runCommand(['run', 'build:pi'])
  await runCommand(['run', 'check:pi'])
  stdout.write('Pi package 集成预检已通过；开始监听 dist/extension 与 dist/web。\n')

  return withProjectArtifactLock(cwd, async () => {
    const watchers = [
      { name: 'extension', args: ['run', 'dev:pi:extension'] },
      { name: 'web', args: ['run', 'dev:pi:web'] },
    ].map(({ name, args }) => ({
      name,
      child: spawnWatcher(args),
    }))

    let stopping = false
    const stopWatchers = async () => {
      if (stopping) return
      stopping = true
      await Promise.all(watchers.map(({ child }) => stopChild(child)))
    }
    const signalHandlers = new Map()
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const handler = () => { void stopWatchers() }
      signalHandlers.set(signal, handler)
      signalTarget.once(signal, handler)
    }

    try {
      const exited = await Promise.race(watchers.map(({ name, child }) => new Promise((resolve) => {
        child.once('error', error => resolve({ name, code: 1, reason: error.message }))
        child.once('exit', (code, signal) => resolve({
          name,
          code: code ?? (signal ? 1 : 0),
          reason: signal ?? `exit code ${code ?? 0}`,
        }))
      })))

      if (!stopping) {
        stderr.write(`Pi development watcher "${exited.name}" stopped unexpectedly (${exited.reason}).\n`)
        await stopWatchers()
        return exited.code || 1
      }
      return 0
    } finally {
      for (const [signal, handler] of signalHandlers) signalTarget.off(signal, handler)
    }
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await runDevPi()
}
