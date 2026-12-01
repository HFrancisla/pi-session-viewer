import { execFileSync, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { parseSessionJsonl } from '../src/core/session-parser'
import { buildSessionView } from '../src/core/session-view'
import { PI_PACKAGE_DIR } from './helpers/pi-runtime'

const projectRoot = path.resolve(import.meta.dirname, '..')

interface ProviderRequest {
  messages?: unknown
  tools?: unknown
}

interface StoredObservationData {
  anchorEntryId: string
  assistantEntryId: string
  system: { kind: string; value?: unknown }
  tools: { kind: string; value?: unknown }
  piVersion?: string
}

interface SessionEntryRecord {
  id?: string
  customType?: string
  message?: { role?: string }
  data?: StoredObservationData
}

function completionChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return JSON.stringify({
    id: 'chatcmpl-embedded-child',
    object: 'chat.completion.chunk',
    created: 1760000000,
    model: 'embedded-child-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

it('嵌入式 child runner 在无法探测 Pi 版本时仍持久化真实 request observation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-viewer-embedded-child-'))
  const runnerDirectory = path.join(root, 'runner')
  const workspace = path.join(root, 'workspace')
  const agentDir = path.join(root, 'agent')
  const childDirectory = path.join(root, 'parent-run', '11111111-1111-4111-8111-111111111111', 'run-0')
  const childSession = path.join(childDirectory, 'session.jsonl')
  const requests: ProviderRequest[] = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProviderRequest)
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    response.write(`data: ${completionChunk({ role: 'assistant', content: 'embedded child complete' })}\n\n`)
    response.write(`data: ${completionChunk({}, 'stop')}\n\n`)
    response.end('data: [DONE]\n\n')
  })

  try {
    await Promise.all([
      mkdir(runnerDirectory, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(agentDir, { recursive: true }),
      mkdir(childDirectory, { recursive: true }),
    ])
    const viewerOutputRoot = path.join(root, 'viewer-dist')
    execFileSync(process.execPath, ['scripts/build-extension.mjs'], {
      cwd: projectRoot,
      env: { ...process.env, PI_SESSION_VIEWER_OUTPUT_ROOT: viewerOutputRoot },
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as AddressInfo).port
    const piUrl = pathToFileURL(path.join(PI_PACKAGE_DIR, 'dist/index.js')).href
    const viewerUrl = pathToFileURL(path.join(viewerOutputRoot, 'extension/index.js')).href
    const runnerFile = path.join(runnerDirectory, 'child-runner.mjs')
    await writeFile(runnerFile, `
import path from 'node:path'
import viewerExtension from ${JSON.stringify(viewerUrl)}
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from ${JSON.stringify(piUrl)}

const cwd = process.env.CHILD_WORKSPACE
const agentDir = process.env.CHILD_AGENT_DIR
const sessionFile = process.env.CHILD_SESSION_FILE
const baseUrl = process.env.CHILD_PROVIDER_BASE_URL

const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false })
modelRuntime.registerProvider('embedded-child', {
  name: 'Embedded Child',
  baseUrl,
  apiKey: 'local',
  api: 'openai-completions',
  models: [{
    id: 'embedded-child-model',
    name: 'Embedded Child Model',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 2048,
  }],
})
const model = modelRuntime.getModel('embedded-child', 'embedded-child-model')
if (!model) throw new Error('embedded child model not registered')

const mutateProviderRequest = (pi) => {
  pi.on('before_provider_request', (event) => {
    const payload = event.payload
    return {
      ...payload,
      messages: payload.messages?.map((message, index) =>
        index === 0 && message.role === 'system'
          ? { ...message, content: 'CHILD_PROVIDER_SYSTEM_OVERRIDE' }
          : message),
      tools: payload.tools?.map((tool) =>
        tool.type === 'function' && tool.function?.name === 'read'
          ? {
              ...tool,
              function: {
                ...tool.function,
                parameters: {
                  ...tool.function.parameters,
                  properties: {
                    ...tool.function.parameters?.properties,
                    provider_marker: { type: 'string' },
                  },
                },
              },
            }
          : tool),
    }
  })
}

const settingsManager = SettingsManager.create(cwd, agentDir)
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  extensionFactories: [mutateProviderRequest, viewerExtension],
  disabledBuiltinExtensions: ['mcp', 'codemode', 'tool-search'],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
})
await resourceLoader.reload()
const sessionManager = SessionManager.open(sessionFile, path.dirname(sessionFile), cwd)
const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model,
  settingsManager,
  sessionManager,
  resourceLoader,
  tools: ['read'],
})
try {
  await session.prompt('embedded child request')
} finally {
  session.dispose()
  await modelRuntime.settleCredentialWrites()
}
`)

    const child = spawn(process.execPath, [runnerFile], {
      cwd: workspace,
      env: {
        ...process.env,
        CHILD_WORKSPACE: workspace,
        CHILD_AGENT_DIR: agentDir,
        CHILD_SESSION_FILE: childSession,
        CHILD_PROVIDER_BASE_URL: `http://127.0.0.1:${port}/v1`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    const [code] = await once(child, 'close') as [number]
    expect(code, `child stdout:\n${stdout}\nchild stderr:\n${stderr}`).toBe(0)

    expect(requests).toHaveLength(1)
    const [request] = requests
    assert.ok(request, 'expected one provider request from the embedded child')
    expect(JSON.stringify(request.messages)).toContain('CHILD_PROVIDER_SYSTEM_OVERRIDE')
    expect(JSON.stringify(request.tools)).toContain('provider_marker')

    const content = await readFile(childSession, 'utf8')
    const entries = content.trim().split('\n').map(line => JSON.parse(line) as SessionEntryRecord)
    const observationEntry = entries.find(entry => entry.customType === 'pi-session-viewer.observation')
    if (!observationEntry?.data) throw new Error('Expected embedded child observation entry')
    const observation = observationEntry.data
    expect(observation).not.toHaveProperty('piVersion')
    expect(entries.find(entry => entry.id === observation.anchorEntryId)?.message?.role).toBe('user')
    expect(entries.find(entry => entry.id === observation.assistantEntryId)?.message?.role).toBe('assistant')
    expect(observation.system).toEqual({
      kind: 'value',
      value: [{ role: 'system', text: 'CHILD_PROVIDER_SYSTEM_OVERRIDE' }],
    })
    expect(observation.tools.kind).toBe('value')
    expect(JSON.stringify(observation.tools.value)).toContain('provider_marker')

    const view = buildSessionView(parseSessionJsonl(content, childSession))
    const assistant = view.events.find(event => event.entryId === observation.assistantEntryId && event.kind === 'assistant')
    expect(assistant?.effectiveState?.prompt?.text).toBe('CHILD_PROVIDER_SYSTEM_OVERRIDE')
    expect(JSON.stringify(assistant?.effectiveState?.tools?.tools)).toContain('provider_marker')
    expect(assistant?.persistedState?.message.content).not.toBe('CHILD_PROVIDER_SYSTEM_OVERRIDE')
    expect(JSON.stringify(assistant?.persistedState?.message.toolsAdded)).not.toContain('provider_marker')
    expect(view.events.some(event => event.kind === 'system-prompt')).toBe(true)
    expect(view.events.some(event => event.kind === 'tool-definitions')).toBe(true)

    if (process.env.PI_VIEWER_KEEP_EMBEDDED_CHILD === '1') {
      console.log(`PI_VIEWER_EMBEDDED_CHILD_ROOT=${root}`)
      console.log(`PI_VIEWER_EMBEDDED_CHILD_SESSION=${childSession}`)
    }
  } finally {
    server.close()
    if (process.env.PI_VIEWER_KEEP_EMBEDDED_CHILD !== '1') {
      await rm(root, { recursive: true, force: true })
    }
  }
}, 30_000)
