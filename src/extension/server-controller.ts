import { startSessionHttpServer, type SessionHttpServer, type SessionHttpServerOptions } from '../server/http-server'
import { createAccessToken } from '../server/security'

export interface SessionViewerPanel {
  readonly url: string
}

export interface ServerControllerOptions {
  webRoot: string
  version?: string
  startServer?: (options: SessionHttpServerOptions) => Promise<SessionHttpServer>
  createToken?: () => string
  openBrowser?: (url: string) => Promise<void> | void
}

export interface ServerController {
  start(sessionRoot: string, cwd?: string): Promise<SessionViewerPanel>
  stop(): Promise<void>
  getPanel(cwd?: string): SessionViewerPanel | undefined
}

function panelFromServer(server: SessionHttpServer, cwd?: string, serverCwd?: string): SessionViewerPanel {
  const hash = new URLSearchParams({ token: server.token })
  if (cwd && cwd !== serverCwd) hash.set('cwd', cwd)
  return {
    url: `${server.url}/#${hash.toString()}`,
  }
}

export function createServerController(options: ServerControllerOptions): ServerController {
  const startServer = options.startServer ?? startSessionHttpServer
  const createToken = options.createToken ?? createAccessToken
  let server: SessionHttpServer | undefined
  let serverCwd: string | undefined
  let serverRoot: string | undefined
  let activeCwd: string | undefined
  let transition: Promise<void> = Promise.resolve()
  let pendingStart: { sessionRoot: string; promise: Promise<SessionViewerPanel> } | undefined

  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = transition.then(operation)
    transition = result.then(() => undefined, () => undefined)
    return result
  }

  const stopRunningServer = async (): Promise<void> => {
    const activeServer = server
    server = undefined
    serverCwd = undefined
    serverRoot = undefined
    if (!activeServer) return
    await activeServer.close()
  }

  const start = (sessionRoot: string, cwd?: string): Promise<SessionViewerPanel> => {
    if (cwd) activeCwd = cwd
    if (pendingStart?.sessionRoot === sessionRoot) return pendingStart.promise

    const serverCwdAtRequest = activeCwd
    const result = serialize(async () => {
      if (server) {
        if (serverRoot === sessionRoot) return panelFromServer(server, activeCwd, serverCwd)
        await stopRunningServer()
      }

      const started = await startServer({
        sessionRoot,
        webRoot: options.webRoot,
        token: createToken(),
        ...(options.version !== undefined ? { version: options.version } : {}),
        ...(serverCwdAtRequest !== undefined ? { currentCwd: serverCwdAtRequest } : {}),
      })
      server = started
      serverCwd = serverCwdAtRequest
      serverRoot = sessionRoot
      const panel = panelFromServer(started, activeCwd, serverCwd)
      if (options.openBrowser) {
        try {
          await options.openBrowser(panel.url)
        } catch {
          // Browser launch is best effort. The fixed Pi widget always exposes the URL.
        }
      }
      return panel
    })
    pendingStart = { sessionRoot, promise: result }
    void result.then(
      () => { if (pendingStart?.promise === result) pendingStart = undefined },
      () => { if (pendingStart?.promise === result) pendingStart = undefined },
    )
    return result
  }

  const stop = (): Promise<void> => {
    pendingStart = undefined
    return serialize(stopRunningServer)
  }

  return {
    start,
    stop,
    getPanel: (cwd?: string) => server
      ? panelFromServer(server, cwd ?? activeCwd, serverCwd)
      : undefined,
  }
}
