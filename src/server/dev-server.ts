import { createServer as createHttpServer } from 'node:http'
import { createServer as createViteServer } from 'vite'
import { createSessionRequestHandler } from './http-server'
import { createAccessToken, LOOPBACK_HOST } from './security'
import { resolveStandaloneSessionRoot } from './standalone-config'
import { parseServerPort } from './runtime-config'

const port = parseServerPort(process.env.PORT, 5174)
const token = process.env.PI_SESSION_VIEWER_DEV_TOKEN ?? createAccessToken()
const sessionRoot = await resolveStandaloneSessionRoot()
const httpServer = createHttpServer()
const vite = await createViteServer({
  root: process.cwd(),
  server: { middlewareMode: true, ws: { server: httpServer } },
  appType: 'spa',
})

httpServer.on('request', createSessionRequestHandler({ sessionRoot, token, version: 'dev' }, (request, response) => {
  vite.middlewares(request, response, (error?: unknown) => {
    response.statusCode = error ? 500 : 404
    response.end(error ? 'Unable to serve request.' : 'Requested resource not found.')
  })
}))

httpServer.listen(port, LOOPBACK_HOST, () => {
  const address = httpServer.address()
  const listeningPort = typeof address === 'object' && address ? address.port : port
  process.stdout.write(`Pi 会话分析 Web 开发服务已启动：http://${LOOPBACK_HOST}:${listeningPort}/#${new URLSearchParams({ token })}\n`)
  process.stdout.write('Vite HMR 已启用：修改 src/web 后当前开发页面会自动更新，不读取 dist/web。\n')
  process.stdout.write(`只读会话目录：${sessionRoot}\n`)
})
