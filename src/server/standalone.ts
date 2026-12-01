import { fileURLToPath } from 'node:url'
import { version as packageVersion } from '../../package.json'
import { resolveStandaloneSessionRoot } from './standalone-config'
import { startSessionHttpServer } from './http-server'
import { createAccessToken } from './security'
import { parseServerPort } from './runtime-config'

const port = parseServerPort(process.env.PORT, 0)
const token = createAccessToken()
const webRoot = fileURLToPath(new URL('../web/', import.meta.url))
const server = await startSessionHttpServer({
  sessionRoot: await resolveStandaloneSessionRoot(),
  webRoot,
  token,
  port,
  version: packageVersion,
  currentCwd: process.cwd(),
})

process.stdout.write(`Pi session viewer started at: ${server.url}/#${new URLSearchParams({ token })}\n`)

let shuttingDown = false
async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  await server.close()
}

process.once('SIGINT', () => { void shutdown() })
process.once('SIGTERM', () => { void shutdown() })
