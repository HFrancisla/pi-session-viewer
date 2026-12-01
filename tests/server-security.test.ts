import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionListResponse } from '../src/core/types'
import { createSerialTaskRunner, startSessionHttpServer, type SessionHttpServer } from '../src/server/http-server'
import { createAccessToken } from '../src/server/security'
import { encodeSessionToken } from '../src/core/session-token'
import { piSessionHeader } from './helpers/pi-session'

const servers: SessionHttpServer[] = []
const directories: string[] = []

afterEach(async () => {
  while (servers.length) await servers.pop()?.close()
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
})

async function createServer(): Promise<SessionHttpServer> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
  directories.push(directory)
  return startServerAt(path.join(directory, 'sessions'), 'a'.repeat(64))
}

async function startServerAt(sessionRoot: string, token: string, webFiles: Record<string, string> = {}): Promise<SessionHttpServer> {
  await mkdir(sessionRoot, { recursive: true })
  const webRoot = path.join(path.dirname(sessionRoot), 'web')
  await mkdir(webRoot, { recursive: true })
  for (const [relativePath, content] of Object.entries(webFiles)) {
    const filePath = path.join(webRoot, relativePath)
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, content)
  }
  const server = await startSessionHttpServer({
    sessionRoot,
    webRoot,
    token,
    version: '0.1.0',
  })
  servers.push(server)
  return server
}

async function createServerWithSessions(files: Record<string, string>): Promise<SessionHttpServer> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
  directories.push(directory)
  const sessionRoot = path.join(directory, 'sessions')
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(sessionRoot, relativePath)
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, content)
  }
  return startServerAt(sessionRoot, 'b'.repeat(64))
}

async function requestStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    request.once('error', reject)
    request.end()
  })
}

async function requestRawPathStatus(url: string, requestPath: string, headers: Record<string, string> = {}): Promise<number> {
  const parsed = new URL(url)
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: requestPath, headers }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    request.once('error', reject)
    request.end()
  })
}

describe('production session HTTP server security', () => {
  it('serializes expensive session-body tasks and keeps the queue usable after a failure', async () => {
    const run = createSerialTaskRunner()
    const events: string[] = []
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = run(async () => {
      events.push('first:start')
      await gate
      events.push('first:end')
      throw new Error('synthetic failure')
    })
    const second = run(async () => {
      events.push('second:start')
      events.push('second:end')
    })

    await Promise.resolve()
    expect(events).toEqual(['first:start'])
    releaseFirst?.()
    await expect(first).rejects.toThrow('synthetic failure')
    await second
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
  })

  it('closes half-open client connections instead of blocking shutdown indefinitely', async () => {
    const server = await createServer()
    const endpoint = new URL(server.url)
    const socket = connect(Number(endpoint.port), endpoint.hostname)
    await once(socket, 'connect')
    socket.write(`GET /api/health HTTP/1.1\r\nHost: ${endpoint.host}\r\n`)
    socket.on('error', () => {})
    const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()))

    await server.close()
    await socketClosed

    expect(socket.destroyed).toBe(true)
  })

  it('generates independent 256-bit URL-safe access tokens', () => {
    const first = createAccessToken()
    const second = createAccessToken()

    expect(first).toHaveLength(43)
    expect(second).toHaveLength(43)
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(second).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(second).not.toBe(first)
  })

  it('rejects an incorrect same-length bearer token', async () => {
    const server = await createServer()

    const response = await fetch(`${server.url}/api/health`, {
      headers: { Authorization: `Bearer ${'z'.repeat(server.token.length)}` },
    })

    expect(response.status).toBe(401)
  })

  it('rejects API requests without the instance token', async () => {
    const server = await createServer()

    const response = await fetch(`${server.url}/api/health`)

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Valid access token required.' })
  })

  it('returns a fixed health payload after authenticating the instance token', async () => {
    const server = await createServer()

    const response = await fetch(`${server.url}/api/health`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok', version: '0.1.0' })
  })

  it('rejects authenticated requests addressed through a non-local Host header', async () => {
    const server = await createServer()

    const status = await requestStatus(`${server.url}/api/health`, {
      Authorization: `Bearer ${server.token}`,
      Host: 'evil.example.test',
    })

    expect(status).toBe(403)
  })

  it('rejects authenticated cross-origin API requests', async () => {
    const server = await createServer()

    const status = await requestStatus(`${server.url}/api/health`, {
      Authorization: `Bearer ${server.token}`,
      Origin: 'https://evil.example.test',
    })

    expect(status).toBe(403)
  })

  it('sets restrictive response headers without enabling CORS', async () => {
    const server = await createServer()

    const response = await fetch(`${server.url}/api/health`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('lists valid Pi sessions regardless of filename and excludes explicit sidecars', async () => {
    const session = '{"type":"session","version":3,"id":"session-1","timestamp":"2026-01-01T10:00:00.000Z","cwd":"/work/demo"}\n'
    const server = await createServerWithSessions({
      'nested/session.jsonl': session,
      'events.jsonl': session,
      'nested/run_transcript.jsonl': session,
      'subagent-artifacts/child.jsonl': session,
      'not-a-session.jsonl': '{"type":"message","id":"entry"}\n',
    })

    const response = await fetch(`${server.url}/api/sessions`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    const payload = await response.json() as { sessions: Array<{ relativePath: string }> }

    expect(response.status).toBe(200)
    expect(payload.sessions.map((item) => item.relativePath).sort()).toEqual(['nested/run_transcript.jsonl', 'nested/session.jsonl'])
  })

  it('lists the same standalone Sessions as browser aggregation', async () => {
    const timestamp = '2026-01-01T10:00:00.000Z'
    const session = (id: string, extra: Record<string, unknown> = {}) => (
      `${piSessionHeader(id, timestamp, '/work/demo', extra)}\n`
    )
    const server = await createServerWithSessions({
      'plain.jsonl': session('plain'),
      'parent/child.jsonl': session('child', { parentSession: 'parent-id' }),
      'child-id.jsonl': session('SuBaGeNt-child'),
      'subagent-artifacts/root-child.jsonl': session('artifact-child'),
      'subagents/root-child.jsonl': session('root-subagents-child'),
      'nested/subagents/child.jsonl': session('nested-subagents-child'),
      '11111111-1111-4111-8111-111111111111/run-0/session.jsonl': session('runnable-root-child'),
      'project/22222222-2222-4222-8222-222222222222/run-2/session.jsonl': session('runnable-nested-child'),
      'project/parent/7df2/run-0/session.jsonl': session('runnable-short-id-child'),
      'project/run-notes/session.jsonl': session('run-notes'),
      'run-0/session.jsonl': session('ordinary-run-directory'),
      'project/run-0/session.jsonl': session('nested-ordinary-run-directory'),
      '2026-10-18T10-00-00-000Z/session.jsonl': session('date-directory'),
      'Subagents/standalone.jsonl': session('case-distinct-directory'),
      'archive/agent_transcript.jsonl': '{"version":1,"recordType":"message","runId":"mirror"}\n',
      'archive/agent_Transcript.jsonl': session('case-distinct-transcript'),
      'invalid/missing-id.jsonl': `${JSON.stringify({ type: 'session', version: 3, timestamp, cwd: '/work/demo' })}\n`,
      'invalid/missing-timestamp.jsonl': `${JSON.stringify({ type: 'session', version: 3, id: 'missing-timestamp', cwd: '/work/demo' })}\n`,
      'invalid/wrong-version.jsonl': `${JSON.stringify({ type: 'session', version: '3', id: 'wrong-version', timestamp, cwd: '/work/demo' })}\n`,
      'invalid/old-version.jsonl': `${JSON.stringify({ type: 'session', version: 2, id: 'old-version', timestamp, cwd: '/work/demo' })}\n`,
      'invalid/non-session.jsonl': '{"type":"message","id":"entry"}\n',
    })

    const response = await fetch(`${server.url}/api/sessions`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    const payload = await response.json() as SessionListResponse
    const expected = [
      'plain.jsonl',
      'child-id.jsonl',
      'parent/child.jsonl',
      'project/run-notes/session.jsonl',
      'run-0/session.jsonl',
      'project/run-0/session.jsonl',
      '2026-10-18T10-00-00-000Z/session.jsonl',
      'Subagents/standalone.jsonl',
      'archive/agent_Transcript.jsonl',
    ].sort()

    expect(response.status).toBe(200)
    expect(payload.sessions.map((item) => item.relativePath).sort()).toEqual(expected)
    expect(payload.projects.length).toBeGreaterThan(0)

    const childResponse = await fetch(`${server.url}/api/sessions/${encodeSessionToken('child-id.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    expect(childResponse.status).toBe(200)

    const mirrorResponse = await fetch(`${server.url}/api/sessions/${encodeSessionToken('archive/agent_transcript.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    expect(mirrorResponse.status).toBe(200)
    expect((await mirrorResponse.json() as { relativePath: string }).relativePath).toBe('archive/agent_transcript.jsonl')
  })

  it('reads a listed session by its opaque file token and preserves the catalog file version', async () => {
    const content = '{"type":"session","version":3,"id":"session-1","timestamp":"2026-01-01T10:00:00.000Z","cwd":"/work/demo"}\n'
    const server = await createServerWithSessions({ 'nested/session.jsonl': content })
    const headers = { Authorization: `Bearer ${server.token}` }
    const catalogResponse = await fetch(`${server.url}/api/sessions`, { headers })
    const catalog = await catalogResponse.json() as { sessions: Array<{ relativePath: string; fileVersion: string }> }
    const listed = catalog.sessions.find((session) => session.relativePath === 'nested/session.jsonl')

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('nested/session.jsonl')}`, { headers })
    const payload = await response.json() as { relativePath: string; fileVersion: string; content: string }

    expect(catalogResponse.status).toBe(200)
    expect(response.status).toBe(200)
    expect(listed?.fileVersion).toBeTruthy()
    expect(payload).toMatchObject({ relativePath: 'nested/session.jsonl', fileVersion: listed?.fileVersion, content })
  })

  it('returns a stable not-found response without exposing local filesystem paths', async () => {
    const server = await createServer()
    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('missing.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Requested session file was not found.' })
  })

  it('treats an unavailable configured session root as a server failure', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const sessionRoot = path.join(directory, 'sessions')
    const server = await startServerAt(sessionRoot, 'f'.repeat(64))
    await rm(sessionRoot, { recursive: true, force: true })

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('missing.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Unable to serve request.' })
  })

  it('serves a repeat read from cache and refetches after the file changes', async () => {
    const relative = 'nested/session.jsonl'
    const first = '{"type":"session","version":3,"id":"session-1","timestamp":"2026-01-01T10:00:00.000Z","cwd":"/work/demo"}\n'
    const server = await createServerWithSessions({ [relative]: first })
    const url = `${server.url}/api/sessions/${encodeSessionToken(relative)}`
    const read = async (): Promise<string> => {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${server.token}` } })
      expect(response.status).toBe(200)
      return (await response.json() as { content: string }).content
    }

    expect(await read()).toBe(first)
    // The second read is answered from the body cache; it must still be complete.
    expect(await read()).toBe(first)

    // Appending changes the file's size, which changes the cache key: a session
    // another process is writing must never come back stale.
    const appended = `${first}{"type":"session_info","id":"info","parentId":"session-1","timestamp":"2026-01-01T10:00:01.000Z","name":"Renamed"}\n`
    const sessionRoot = directories.at(-1) as string
    await writeFile(path.join(sessionRoot, 'sessions', relative), appended)
    expect(await read()).toBe(appended)
  })

  it('reads a subagent transcript by its token, which subagent navigation needs', async () => {
    // pi-subagents reports `<runId>_<agent>_transcript.jsonl` as the result of a
    // subagent call, so the viewer must be able to open it. The catalog still
    // hides these files from the session list (asserted above).
    const content = '{"version":1,"recordType":"message","runId":"child-1"}\n'
    const server = await createServerWithSessions({ 'subagent-artifacts/child-1_scout_transcript.jsonl': content })

    const response = await fetch(
      `${server.url}/api/sessions/${encodeSessionToken('subagent-artifacts/child-1_scout_transcript.jsonl')}`,
      { headers: { Authorization: `Bearer ${server.token}` } },
    )
    const payload = await response.json() as { content: string }

    expect(response.status).toBe(200)
    expect(payload.content).toBe(content)
  })

  it('still refuses the sidecar event log', async () => {
    const server = await createServerWithSessions({ 'events.jsonl': '{"type":"event"}\n' })

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('events.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.status).toBe(404)
  })

  it('reads a subagent session file under subagent-artifacts by its token', async () => {
    const content = '{"type":"session","version":3,"id":"child-1","timestamp":"2026-01-01T10:05:00.000Z","cwd":"/work/demo","parentSession":"session-1"}\n'
    const server = await createServerWithSessions({ 'subagent-artifacts/child-1.jsonl': content })

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('subagent-artifacts/child-1.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    const payload = await response.json() as { relativePath: string; content: string }

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({ relativePath: 'subagent-artifacts/child-1.jsonl', content })
  })

  it('rejects a file token that resolves outside the configured session root', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const sessionRoot = path.join(directory, 'sessions')
    const content = '{"type":"session","id":"secret"}\n'
    await writeFile(path.join(directory, 'secret.jsonl'), content)
    const server = await startServerAt(sessionRoot, 'c'.repeat(64))

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('../secret.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    const payload = await response.json() as { error: string }

    expect(response.status).toBe(404)
    expect(payload.error).toBe('Requested file is outside allowed directory.')
  })

  it('rejects a session symlink that escapes the configured root', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const sessionRoot = path.join(directory, 'sessions')
    await mkdir(sessionRoot, { recursive: true })
    await writeFile(path.join(directory, 'secret.jsonl'), '{"type":"session","id":"secret"}\n')
    await symlink('../secret.jsonl', path.join(sessionRoot, 'escape.jsonl'))
    const server = await startServerAt(sessionRoot, 'd'.repeat(64))

    const response = await fetch(`${server.url}/api/sessions/${encodeSessionToken('escape.jsonl')}`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    const payload = await response.json() as { error: string }

    expect(response.status).toBe(404)
    expect(payload.error).toBe('Requested file is outside allowed directory.')
  })

  it('serves the SPA with immutable caching only for Vite fingerprinted assets', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const server = await startServerAt(path.join(directory, 'sessions'), 'e'.repeat(64), {
      'index.html': '<!doctype html><title>Pi Session Viewer</title>',
      'favicon.svg': '<svg />',
      'assets/app-deadbeef.js': 'console.log("viewer")',
      'assets/runtime.js': 'console.log("not fingerprinted")',
    })

    const entrypoint = await fetch(server.url)
    const favicon = await fetch(`${server.url}/favicon.svg`)
    const fingerprintedAsset = await fetch(`${server.url}/assets/app-deadbeef.js`)
    const unfingerprintedAsset = await fetch(`${server.url}/assets/runtime.js`)

    expect(entrypoint.status).toBe(200)
    expect(entrypoint.headers.get('content-type')).toContain('text/html')
    expect(entrypoint.headers.get('cache-control')).toBe('no-store')
    expect(await entrypoint.text()).toContain('Pi Session Viewer')
    expect(favicon.status).toBe(200)
    expect(favicon.headers.get('cache-control')).toBe('no-store')
    expect(fingerprintedAsset.status).toBe(200)
    expect(fingerprintedAsset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(unfingerprintedAsset.headers.get('cache-control')).toBe('no-store')
  })

  it('allows read-only GET requests only on the API surface', async () => {
    const server = await createServer()

    const response = await fetch(`${server.url}/api/health`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.token}` },
    })

    expect(response.status).toBe(405)
  })

  it('does not use SPA fallback for a static path that escapes the web root', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    await writeFile(path.join(directory, 'secret'), 'not for the web')
    const server = await startServerAt(path.join(directory, 'sessions'), 'g'.repeat(64), {
      'index.html': '<!doctype html><title>viewer</title>',
    })

    const status = await requestRawPathStatus(server.url, '/%2e%2e/secret')

    expect(status).toBe(404)
  })

  it('returns a client error for malformed encoded session tokens', async () => {
    const server = await createServer()

    for (const token of ['%', '!', 'a', 'YWJj=']) {
      const status = await requestRawPathStatus(server.url, `/api/sessions/${token}`, {
        Authorization: `Bearer ${server.token}`,
      })
      expect(status, token).toBe(400)
    }
  })

  it('resolves subagent target preferring runnable session over transcript mirror', async () => {
    const runId = '11111111-2222-3333-4444-555555555555'
    const parentPath = 'project/alpha.jsonl'
    const runnablePath = `project/alpha/${runId}/run-0/session.jsonl`
    const transcriptPath = `project/subagent-artifacts/${runId}_scout_transcript.jsonl`
    const parentContent = piSessionHeader('parent', '2026-01-01T10:00:00.000Z', '/work') + '\n'
    const runnableContent = piSessionHeader('child', '2026-01-01T10:05:00.000Z', '/work') + '\n'
    const transcriptContent = '{"type":"transcript","messages":[]}\n'

    const server = await createServerWithSessions({
      [parentPath]: parentContent,
      [runnablePath]: runnableContent,
      [transcriptPath]: transcriptContent,
    })

    const response = await fetch(
      `${server.url}/api/resolve?target=${encodeURIComponent(transcriptPath)}&parent=${encodeURIComponent(parentPath)}`,
      { headers: { Authorization: `Bearer ${server.token}` } },
    )
    expect(response.status).toBe(200)
    const payload = await response.json() as { relativePath: string; content: string }
    expect(payload.relativePath).toBe(runnablePath)
    expect(payload.content).toBe(runnableContent)
  })

  it('resolves a sessions-root-prefixed child when the server already serves one project directory', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const projectRoot = path.join(directory, '--project--')
    const runId = '11111111-2222-3333-4444-555555555555'
    const parentPath = 'alpha.jsonl'
    const runnablePath = `alpha/${runId}/run-0/session.jsonl`
    const globallyRelativeTarget = `--project--/${runnablePath}`
    const parentContent = piSessionHeader('parent', '2026-01-01T10:00:00.000Z', '/work') + '\n'
    const runnableContent = piSessionHeader('child', '2026-01-01T10:05:00.000Z', '/work') + '\n'

    for (const [relativePath, content] of Object.entries({
      [parentPath]: parentContent,
      [runnablePath]: runnableContent,
    })) {
      const filePath = path.join(projectRoot, relativePath)
      await mkdir(path.dirname(filePath), { recursive: true })
      await writeFile(filePath, content)
    }
    const server = await startServerAt(projectRoot, 'c'.repeat(64))

    const response = await fetch(
      `${server.url}/api/resolve?target=${encodeURIComponent(globallyRelativeTarget)}&parent=${encodeURIComponent(parentPath)}`,
      { headers: { Authorization: `Bearer ${server.token}` } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as { relativePath: string; content: string }
    expect(payload.relativePath).toBe(runnablePath)
    expect(payload.content).toBe(runnableContent)
  })

  it('returns 422 with subagent-transcript-only when only a transcript mirror exists', async () => {
    const runId = '11111111-2222-3333-4444-555555555555'
    const parentPath = 'project/alpha.jsonl'
    const transcriptPath = `project/subagent-artifacts/${runId}_scout_transcript.jsonl`
    const parentContent = piSessionHeader('parent', '2026-01-01T10:00:00.000Z', '/work') + '\n'
    const transcriptContent = '{"type":"transcript","messages":[]}\n'

    const server = await createServerWithSessions({
      [parentPath]: parentContent,
      [transcriptPath]: transcriptContent,
    })

    const response = await fetch(
      `${server.url}/api/resolve?target=${encodeURIComponent(transcriptPath)}&parent=${encodeURIComponent(parentPath)}`,
      { headers: { Authorization: `Bearer ${server.token}` } },
    )
    expect(response.status).toBe(422)
    const payload = await response.json() as { code: string; error: string }
    expect(payload.code).toBe('subagent-transcript-only')
  })

  it('returns 404 when target does not exist', async () => {
    const server = await createServer()
    const response = await fetch(`${server.url}/api/resolve?target=missing.jsonl`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    expect(response.status).toBe(404)
  })

  it('returns 400 when resolve target parameter is missing', async () => {
    const server = await createServer()
    const response = await fetch(`${server.url}/api/resolve`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    expect(response.status).toBe(400)
  })

  it('rejects path traversal in resolve target', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-server-'))
    directories.push(directory)
    const sessionRoot = path.join(directory, 'sessions')
    await writeFile(path.join(directory, 'secret.jsonl'), '{"type":"session","id":"secret"}\n')
    const server = await startServerAt(sessionRoot, 'd'.repeat(64))

    const response = await fetch(`${server.url}/api/resolve?target=../secret.jsonl`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
    expect(response.status).toBe(404)
  })
})
