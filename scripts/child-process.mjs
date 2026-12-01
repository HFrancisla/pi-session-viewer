const EXIT_GRACE_MS = 3_000
const STARTUP_TIMEOUT_MS = 15_000
const MAX_STARTUP_OUTPUT_BYTES = 64 * 1024

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null
}

export function waitForStdoutLine(
  child,
  predicate,
  { timeoutMs = STARTUP_TIMEOUT_MS, maxOutputBytes = MAX_STARTUP_OUTPUT_BYTES } = {},
) {
  if (!child?.stdout) return Promise.reject(new Error('Child process stdout is not piped'))
  if (hasExited(child)) return Promise.reject(new Error('Child process exited before expected startup output'))

  return new Promise((resolve, reject) => {
    let output = ''
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const onData = (chunk) => {
      output += String(chunk)
      if (Buffer.byteLength(output, 'utf8') > maxOutputBytes) {
        finish(reject, new Error(`Child process startup output exceeded ${maxOutputBytes} bytes`))
        return
      }
      const line = output.split(/\r?\n/).find(predicate)
      if (line !== undefined) finish(resolve, line)
    }
    const onError = (error) => finish(reject, error)
    const onExit = (code) => finish(reject, new Error(`Child process exited before expected startup output (${code})`))
    const timer = setTimeout(
      () => finish(reject, new Error(`Timed out after ${timeoutMs}ms waiting for child process startup output`)),
      timeoutMs,
    )

    child.stdout.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
    if (hasExited(child)) onExit(child.exitCode)
  })
}

async function waitForExit(child, timeoutMs) {
  if (hasExited(child)) return true
  return new Promise((resolve) => {
    let settled = false
    const finish = (exited) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(exited)
    }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', onExit)
    if (hasExited(child)) finish(true)
  })
}

export async function terminateChild(child, graceMs = EXIT_GRACE_MS) {
  if (!child || hasExited(child)) return

  child.kill('SIGTERM')
  if (await waitForExit(child, graceMs)) return

  child.kill('SIGKILL')
  if (!await waitForExit(child, graceMs)) {
    throw new Error('Child process did not exit after SIGKILL')
  }
}
