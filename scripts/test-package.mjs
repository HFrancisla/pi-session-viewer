import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { terminateChild, waitForStdoutLine } from './child-process.mjs'

const run = promisify(execFile)
const projectRoot = process.cwd()
const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-package-'))
const packRoot = await mkdtemp(path.join(os.tmpdir(), 'pi-session-viewer-tarball-'))
const packDestination = path.join(packRoot, 'pack')
const npmChildEnv = { ...process.env, npm_config_dry_run: 'false' }
await mkdir(packDestination)
let child
let browser
let failure

try {
  await run('npm', ['pack', '--ignore-scripts', '--dry-run=false', '--pack-destination', packDestination], {
    cwd: projectRoot,
    env: npmChildEnv,
  })
  const tarballs = (await readdir(packDestination)).filter((name) => name.endsWith('.tgz'))
  if (tarballs.length !== 1) throw new Error('Expected exactly one npm package tarball')
  const tarballPath = path.join(packDestination, tarballs[0])

  await run('npm', ['install', '--dry-run=false', '--prefix', temporaryRoot, '--omit=dev', '--omit=peer', '--ignore-scripts', tarballPath], {
    cwd: projectRoot,
    env: npmChildEnv,
  })

  const installedRoot = path.join(temporaryRoot, 'node_modules', '@hfrancisla', 'pi-session-viewer')
  const extensionPath = path.join(installedRoot, 'dist', 'extension', 'index.js')
  const standalonePath = path.join(installedRoot, 'dist', 'standalone', 'index.js')
  const bundledLicensesPath = path.join(installedRoot, 'dist', 'web', 'licenses.md')
  const additionalLicensesPath = path.join(installedRoot, 'THIRD_PARTY_LICENSES.md')
  const publicFiles = new Set(['package.json', 'README.md', 'README.zh-CN.md', 'THIRD_PARTY_LICENSES.md', 'LICENSE'])
  const files = (await readdir(installedRoot, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(installedRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  for (const file of [
    ...publicFiles,
    'dist/extension/index.js',
    'dist/standalone/index.js',
    'dist/web/index.html',
    'dist/web/favicon.svg',
    'dist/web/licenses.md',
  ]) {
    if (!files.includes(file)) throw new Error(`Package is missing ${file}`)
  }
  for (const file of files) {
    if (!publicFiles.has(file) && !file.startsWith('dist/')) throw new Error(`Unexpected package file: ${file}`)
    if (file.endsWith('.map')) throw new Error(`Published package unexpectedly contains a source map: ${file}`)
  }

  const extensionBundle = await readFile(extensionPath, 'utf8')
  const standaloneBundle = await readFile(standalonePath, 'utf8')
  const bundledLicenses = await readFile(bundledLicensesPath, 'utf8')
  const additionalLicenses = await readFile(additionalLicensesPath, 'utf8')
  for (const dependency of ['diff', 'lucide-react', 'react-dom', 'react-virtuoso', 'react']) {
    if (!bundledLicenses.includes(`## ${dependency} - `)) {
      throw new Error(`Generated Web licenses are missing ${dependency}`)
    }
  }
  for (const dependency of ['@earendil-works/pi-ai', 'IBM Plex Mono', 'IBM Plex Sans']) {
    if (!additionalLicenses.includes(`## ${dependency} `)) {
      throw new Error(`Additional third-party licenses are missing ${dependency}`)
    }
  }
  for (const [name, bundle] of [['extension', extensionBundle], ['standalone', standaloneBundle]]) {
    if (bundle.includes('devDependencies') || bundle.includes('publishConfig')) {
      throw new Error(`Published ${name} bundle unexpectedly embeds the package manifest`)
    }
  }
  if (standaloneBundle.includes('node_modules/@earendil-works/pi-coding-agent/')) {
    throw new Error('Published standalone bundle unexpectedly embeds the Pi peer runtime')
  }
  if (/(?:from|require\()\s*["']vite["']/.test(extensionBundle) || extensionBundle.includes('createViteServer')) {
    throw new Error('Published extension bundle unexpectedly includes Vite runtime code')
  }
  const normalizedBundle = extensionBundle.replaceAll('\\', '/')
  const normalizedSourceRoot = `${projectRoot.replaceAll('\\', '/')}/src/`
  if (normalizedBundle.includes(normalizedSourceRoot)) {
    throw new Error('Published extension bundle contains an absolute local source path')
  }

  await run(process.execPath, ['--input-type=module', '-e', `const loaded = await import(${JSON.stringify(pathToFileURL(extensionPath).href)}); if (typeof loaded.default !== 'function') process.exit(1)`])

  const env = { ...process.env, PI_CODING_AGENT_SESSION_DIR: path.join(temporaryRoot, 'sessions') }
  child = spawn(process.execPath, [standalonePath], {
    cwd: temporaryRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const startupLine = await waitForStdoutLine(child, line => line.includes('http://127.0.0.1:'))
  const startupUrl = startupLine.match(/http:\/\/127\.0\.0\.1:\d+\/#\S+/)?.[0]
  if (!startupUrl) throw new Error('Standalone server did not print an authenticated startup URL')
  const url = new URL(startupUrl)
  const token = new URLSearchParams(url.hash.slice(1)).get('token')
  if (!token || token.length < 43) throw new Error('Standalone server did not generate an access token')
  const unauthorized = await fetch(`${url.origin}/api/health`)
  if (unauthorized.status !== 401) throw new Error('Standalone health endpoint accepts unauthenticated requests')
  const response = await fetch(`${url.origin}/api/health`, { headers: { Authorization: `Bearer ${token}` } })
  if (response.status !== 200) throw new Error(`standalone health check failed with status ${response.status}`)

  browser = await chromium.launch()
  const page = await browser.newPage()
  const pageErrors = []
  const failedRequests = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('requestfailed', request => failedRequests.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? 'failed'}`))
  const navigation = await page.goto(startupUrl, { waitUntil: 'networkidle' })
  if (!navigation?.ok()) throw new Error(`packaged viewer navigation failed with status ${navigation?.status() ?? 'unknown'}`)
  const productName = await page.locator('.product-mark strong').textContent()
  if (productName !== 'Pi Session Viewer') throw new Error(`packaged viewer did not render: ${JSON.stringify(productName)}`)
  if (pageErrors.length > 0) throw new Error(`packaged viewer raised page errors: ${pageErrors.join('; ')}`)
  if (failedRequests.length > 0) throw new Error(`packaged viewer had failed requests: ${failedRequests.join('; ')}`)
} catch (error) {
  failure = error
} finally {
  const cleanup = await Promise.allSettled([
    browser?.close(),
    terminateChild(child),
    rm(temporaryRoot, { recursive: true, force: true }),
    rm(packRoot, { recursive: true, force: true }),
  ])
  const failures = cleanup.filter(result => result.status === 'rejected')
  if (failures.length > 0) {
    const reasons = failures.map(result => result.reason)
    failure = failure
      ? new AggregateError([failure, ...reasons], 'Package test and cleanup failed')
      : new AggregateError(reasons, 'Package test cleanup failed')
  }
}

if (failure) throw failure
