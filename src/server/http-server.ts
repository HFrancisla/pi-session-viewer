import { createServer, type Server } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hasValidBearerToken, isAllowedHost, isAllowedOrigin, LOOPBACK_HOST } from './security'
import {
  discoverSessionCatalog,
  openResolvedSessionFile,
  resolveAllowedSessionFile,
  resolveSessionTarget,
  SessionFileAccessError,
  type ResolvedSessionFile,
} from './session-discovery'
import { computeContextProjections } from './context-projection'
import { readStaticAsset } from './static-assets'
import { createLruCache, type LruCache } from '../core/lru-cache'
import { fileVersionKey, readSnapshotText } from './file-snapshot'
import { decodeSessionToken } from '../core/session-token'

interface SessionRequestOptions {
  sessionRoot: string
  token: string
  version?: string
  currentCwd?: string
}

export interface SessionHttpServerOptions extends SessionRequestOptions {
  webRoot: string
  port?: number
}

type WebHandler = (request: IncomingMessage, response: ServerResponse, pathname: string) => void | Promise<void>

export interface SessionHttpServer {
  readonly token: string
  readonly url: string
  close(): Promise<void>
}

const CONTENT_SECURITY_POLICY = "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
}

function sendJsonBody(response: ServerResponse, statusCode: number, body: string): void {
  response.statusCode = statusCode
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.setHeader('Cache-Control', 'no-store')
  response.end(body)
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  sendJsonBody(response, statusCode, JSON.stringify(body))
}

/**
 * Serialized session payloads, keyed by file identity and requested session token.
 *
 * Answering a session request means reading the file, projecting selected branches
 * through Pi, and serializing a body that can run to megabytes — all inside the
 * Pi process. Switching between sessions is the viewer's main gesture, so the
 * last few bodies are kept; a changed file changes its key and refetches.
 *
 * Weight is the serialized UTF-8 byte size so the budget remains accurate for
 * sessions containing non-ASCII prompts and tool payloads.
 */
const SESSION_BODY_CACHE_BYTES = 64 * 1024 * 1024
type SessionBodyCache = LruCache<string>
type SessionBodyTaskRunner = <T>(task: () => Promise<T>) => Promise<T>

export function createSerialTaskRunner(): SessionBodyTaskRunner {
  let tail = Promise.resolve()
  return <T>(task: () => Promise<T>) => {
    const result = tail.then(task, task)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
}

async function sendSessionPayload(
  response: ServerResponse,
  sessionBodies: SessionBodyCache,
  runBodyTask: SessionBodyTaskRunner,
  resolved: ResolvedSessionFile,
  token: string,
): Promise<void> {
  const body = await runBodyTask(async () => {
    const opened = await openResolvedSessionFile(resolved)
    try {
      const fileVersion = fileVersionKey(opened.stat)
      const cacheKey = [opened.absolute, token, fileVersion].join('\u0000')
      const cached = sessionBodies.get(cacheKey)
      if (cached !== undefined) return cached

      const content = await readSnapshotText(opened.handle, opened.stat.size)
      // Pi's persisted model-context projection is computed by Pi itself; when
      // Pi is not reachable the field stays absent and the UI shows no marks.
      const contextProjections = await computeContextProjections(content, opened.relative)
      const body = JSON.stringify({
        token,
        relativePath: opened.relative,
        modifiedAt: opened.stat.mtime.toISOString(),
        fileVersion,
        content,
        ...(contextProjections ? { contextProjections } : {}),
      })
      sessionBodies.set(cacheKey, body)
      return body
    } finally {
      await opened.handle.close()
    }
  })
  sendJsonBody(response, 200, body)
}

async function sendResolvedSessionPayload(
  response: ServerResponse,
  sessionBodies: SessionBodyCache,
  runBodyTask: SessionBodyTaskRunner,
  resolved: ResolvedSessionFile,
  token: string,
): Promise<void> {
  try {
    await sendSessionPayload(response, sessionBodies, runBodyTask, resolved, token)
  } catch (error) {
    if (!(error instanceof SessionFileAccessError)) throw error
    sendJson(response, 404, { error: error.message })
  }
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: SessionRequestOptions,
  sessionBodies: SessionBodyCache,
  runBodyTask: SessionBodyTaskRunner,
  serveWeb: WebHandler,
): Promise<void> {
  setSecurityHeaders(response)

  if (!isAllowedHost(request.headers.host)) {
    sendJson(response, 403, { error: 'Only local loopback access is allowed.' })
    return
  }

  if (!isAllowedOrigin(request)) {
    sendJson(response, 403, { error: 'Cross-origin request rejected.' })
    return
  }

  const pathname = (request.url ?? '/').split('?', 1)[0] || '/'

  if (pathname.startsWith('/api/') && !hasValidBearerToken(request, options.token)) {
    sendJson(response, 401, { error: 'Valid access token required.' })
    return
  }

  if (pathname.startsWith('/api/') && request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    sendJson(response, 405, { error: 'Only read-only GET requests are supported.' })
    return
  }

  if (pathname === '/api/health') {
    sendJson(response, 200, { status: 'ok', version: options.version ?? 'unknown' })
    return
  }

  if (pathname === '/api/sessions') {
    sendJson(response, 200, await discoverSessionCatalog(options.sessionRoot, options.currentCwd))
    return
  }

  if (pathname === '/api/resolve') {
    const searchParams = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams
    const target = searchParams.get('target')
    const parent = searchParams.get('parent') ?? undefined
    if (!target) {
      sendJson(response, 400, { error: 'Target session identifier is required.' })
      return
    }

    const result = await resolveSessionTarget(options.sessionRoot, target, parent)
    if (result.kind === 'transcript-only') {
      sendJson(response, 422, {
        error: 'Subagent transcript is not a runnable session.',
        code: 'subagent-transcript-only',
      })
      return
    }
    if (result.kind === 'not-found') {
      sendJson(response, 404, { error: `No session file found for ${target}` })
      return
    }
    await sendResolvedSessionPayload(response, sessionBodies, runBodyTask, result, result.token)
    return
  }

  const sessionPathPrefix = '/api/sessions/'
  if (pathname.startsWith(sessionPathPrefix)) {
    let token: string
    try {
      token = decodeURIComponent(pathname.slice(sessionPathPrefix.length))
      decodeSessionToken(token)
    } catch {
      sendJson(response, 400, { error: 'Invalid session file identifier.' })
      return
    }
    let resolved: Awaited<ReturnType<typeof resolveAllowedSessionFile>>
    try {
      resolved = await resolveAllowedSessionFile(options.sessionRoot, token)
    } catch (error) {
      if (!(error instanceof SessionFileAccessError)) throw error
      sendJson(response, 404, { error: error.message })
      return
    }
    await sendResolvedSessionPayload(response, sessionBodies, runBodyTask, resolved, token)
    return
  }

  if (pathname.startsWith('/api/')) {
    sendJson(response, 404, { error: 'Requested resource not found.' })
    return
  }

  await serveWeb(request, response, pathname)
}

/** One request pipeline for the packaged server and the Vite dev server. */
export function createSessionRequestHandler(options: SessionRequestOptions, serveWeb: WebHandler) {
  const sessionBodies = createLruCache<string>({
    maxEntries: 8,
    maxWeight: SESSION_BODY_CACHE_BYTES,
    weigh: (body) => Buffer.byteLength(body, 'utf8'),
  })
  // A body build retains the source, Pi projections, and serialized JSON at once.
  // Serialize builds across distinct sessions so parallel browser requests cannot
  // multiply that peak memory inside the Pi process.
  const runBodyTask = createSerialTaskRunner()
  return (request: IncomingMessage, response: ServerResponse) => {
    void handleRequest(request, response, options, sessionBodies, runBodyTask, serveWeb).catch(() => {
      if (!response.headersSent) sendJson(response, 500, { error: 'Unable to serve request.' })
      else response.destroy()
    })
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const address = server.address() as AddressInfo
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, LOOPBACK_HOST)
  })
}

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    // Viewer 停止意味着本地面板生命周期结束；不要让半开或长请求无限阻塞 Pi 退出。
    // 必须先调用 close() 停止接收新连接，再强制关闭当前连接，避免两者之间的竞态。
    server.closeAllConnections()
  })
}

export async function startSessionHttpServer(options: SessionHttpServerOptions): Promise<SessionHttpServer> {
  const handle = createSessionRequestHandler(options, async (request, response, pathname) => {
    if (request.method === 'GET') {
      const asset = await readStaticAsset(options.webRoot, pathname)
      if (asset) {
        response.statusCode = 200
        response.setHeader('Content-Type', asset.contentType)
        response.setHeader('Cache-Control', asset.cacheControl)
        response.end(asset.body)
        return
      }
    }
    sendJson(response, 404, { error: 'Requested resource not found.' })
  })
  const httpServer = createServer((request, response) => {
    response.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY)
    handle(request, response)
  })
  const port = await listen(httpServer, options.port ?? 0)
  return {
    token: options.token,
    url: `http://${LOOPBACK_HOST}:${port}`,
    close: () => close(httpServer),
  }
}
