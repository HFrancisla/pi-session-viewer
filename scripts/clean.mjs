import { rm } from 'node:fs/promises'
import path from 'node:path'
import { withProjectArtifactLock } from './project-artifact-lock.mjs'

const projectRoot = process.cwd()
await withProjectArtifactLock(projectRoot, async () => {
  await Promise.all(
    ['.tmp', 'test-results', 'playwright-report'].map((directory) =>
      rm(path.resolve(projectRoot, directory), { recursive: true, force: true }),
    ),
  )
})
