import { spawn } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { assertPiArtifacts } from './artifact-build.mjs'
import { terminateChild } from './child-process.mjs'

const projectRoot = process.cwd()
const distRoot = path.join(projectRoot, 'dist')
const extension = path.join(distRoot, 'extension', 'index.js')
await assertPiArtifacts(distRoot)

const piCommand = process.platform === 'win32' ? 'pi.cmd' : 'pi'
const child = spawn(piCommand, [
  '--mode', 'rpc', '--no-extensions', '--extension', extension,
  '--no-session', '--no-mcp', '--no-skills', '--no-context-files', '--offline',
], {
  cwd: projectRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
})

let stderr = ''
child.stderr?.on('data', chunk => { stderr += String(chunk) })
const lines = createInterface({ input: child.stdout })

try {
  const response = new Promise((resolve, reject) => {
    let settled = false
    const timeout = setTimeout(() => finish(reject, new Error('Pi command registration check timed out')), 10_000)
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      lines.off('line', onLine)
      callback(value)
    }
    const onLine = (line) => {
      let record
      try { record = JSON.parse(line) } catch { return }
      if (record.type === 'extension_error') {
        finish(reject, new Error(`Pi failed to load session-viewer: ${JSON.stringify(record)}`))
        return
      }
      if (record.type !== 'response' || record.id !== 'commands') return
      if (!record.success) {
        finish(reject, new Error(`Pi get_commands failed: ${JSON.stringify(record)}`))
        return
      }
      finish(resolve, record)
    }
    lines.on('line', onLine)
    child.once('error', error => finish(reject, error))
    child.once('exit', code => {
      if (code !== null) finish(reject, new Error(`Pi exited before command check completed (${code}): ${stderr.trim()}`))
    })
  })

  child.stdin.write(`${JSON.stringify({ id: 'commands', type: 'get_commands' })}\n`)
  const record = await response
  const commands = record.data?.commands
  if (!Array.isArray(commands) || !commands.some(command => command?.name === 'session-viewer')) {
    throw new Error('Pi loaded the bundle but /session-viewer was not registered')
  }
  process.stdout.write('OK: Pi loads dist/extension/index.js and registers /session-viewer.\n')
} finally {
  lines.close()
  await terminateChild(child)
}
