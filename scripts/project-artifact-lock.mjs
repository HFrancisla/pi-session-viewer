import path from 'node:path'
import lockfile from 'proper-lockfile'

const LOCK_NAME = '.pi-session-viewer.lock'

export async function withProjectArtifactLock(projectRoot, operation) {
  let release
  try {
    release = await lockfile.lock(projectRoot, {
      lockfilePath: path.join(projectRoot, LOCK_NAME),
      realpath: false,
      retries: 0,
    })
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ELOCKED') {
      throw new Error('Project artifact operation is already running.', { cause: error })
    }
    throw error
  }
  try {
    return await operation()
  } finally {
    await release()
  }
}
