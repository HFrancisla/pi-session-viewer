import { spawn, execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { readFile, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { expect, it } from 'vitest'
import { parseSessionJsonl } from '../src/core/session-parser'
import { buildSessionView } from '../src/core/session-view'
import { PI_PACKAGE_DIR, PI_VERSION } from './helpers/pi-runtime'

interface RpcRecord {
  type: string
  id?: string
  command?: string
  success?: boolean
  error?: string
  data?: { disposition?: string; cancelled?: boolean; commands?: Array<{ name: string }> }
}

interface StoredObservationData {
  schemaVersion?: number
  piVersion?: string
  anchorEntryId?: string
  assistantEntryId: string
  system: { kind: string }
  tools: { kind: string }
  toolSources?: Array<{ name: string; sourceInfo?: unknown }>
  payload?: unknown
  messages?: unknown
  input?: unknown
}

interface SessionEntryRecord {
  id?: string
  type?: string
  customType?: string
  message?: { role?: string; content?: unknown }
  data?: StoredObservationData
}

type ObservationEntryRecord = SessionEntryRecord & { data: StoredObservationData }

function observationEntries(entries: SessionEntryRecord[]): ObservationEntryRecord[] {
  return entries.filter((entry): entry is ObservationEntryRecord =>
    entry.customType === 'pi-session-viewer.observation' && entry.data !== undefined)
}

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function completionChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return JSON.stringify({
    id: 'chatcmpl-viewer-audit',
    object: 'chat.completion.chunk',
    created: 1760000000,
    model: 'audit-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

/**
 * Real Pi CLI + real extension hooks + a local fake OpenAI-compatible provider.
 * There are no live provider credentials or external API calls. The fake provider
 * requests bash once, receives the actual tool result, then answers two user turns.
 */
it.each([
  ['before', true],
  ['after', true],
  ['none', false],
] as const)('真实 Pi 保留实际请求提示词、工具轮次（Viewer 顺序：%s）', async (viewerOrder, withViewer) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-viewer-live-'))
  const sessionDirectory = path.join(directory, 'sessions')
  const requestEvents = new EventEmitter()
  let retried = false
  const requests: Array<{ model?: string; messages?: Array<{ role?: string; content?: unknown }>; tools?: unknown[] }> = []
  const requestForUser = (text: string) => {
    const request = requests.find((candidate) => {
      const latestUser = candidate.messages?.filter(message => message.role === 'user').at(-1)
      return JSON.stringify(latestUser?.content).includes(text)
    })
    assert.ok(request, 'expected a provider request for ' + text)
    return request
  }
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }

    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const requestIndex = requests.length
      const latestUser = requests.at(-1)?.messages?.filter(message => message.role === 'user').at(-1)
      const input = JSON.stringify(latestUser?.content)
      requestEvents.emit('request', input)
      if (input.includes('Abort request')) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.flushHeaders()
        return
      }
      if (input.includes('Failed request')) {
        response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({error:{message:'test failure'}}))
        return
      }
      if (input.includes('Retry request') && !retried) {
        retried = true
        response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' }).end(JSON.stringify({error:{message:'test retry'}}))
        return
      }

      // First request asks Pi to execute a harmless local bash command.
      const delta = requestIndex === 1
        ? {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_viewer_audit',
              type: 'function',
              function: { name: 'bash', arguments: '{"command":"printf viewer_tool_ok"}' },
            }],
          }
        : {
            role: 'assistant',
            content: requestIndex === 2 ? 'First turn complete.'
              : requestIndex === 3 ? 'Second turn complete.'
              : requestIndex === 4 ? 'Third turn complete.'
              : 'Fourth turn complete.',
          }

      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      response.write(`data: ${completionChunk(delta)}\n\n`)
      response.write(`data: ${completionChunk({}, requestIndex === 1 ? 'tool_calls' : 'stop')}\n\n`)
      response.end('data: [DONE]\n\n')
    } catch {
      response.writeHead(500).end()
    }
  })

  let child: ReturnType<typeof spawn> | undefined
  try {
    await mkdir(sessionDirectory)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as AddressInfo).port

    const providerExtension = path.join(directory, 'provider.mjs')
    await writeFile(providerExtension, `
export default function(pi) {
  pi.on('before_agent_start', event => {
    if (['Abort request', 'Failed request', 'Retry request'].includes(event.prompt)) return { systemPrompt: event.prompt + ' override' };
    if (event.prompt === 'Forced text') return { systemPrompt: 'EXPLICIT_OVERRIDE' };
    if (event.prompt === 'Forced empty') return { systemPrompt: '' };
    if (event.prompt === 'Changed tools') {
      event.systemPromptOptions.sections.custom_section = 'exact native content';
      pi.setActiveTools(['read']);
    }
  });
  pi.on('before_provider_request', event => {
    let payload = event.payload;
    if (payload.messages?.[0]?.content === 'EXPLICIT_OVERRIDE') {
      payload = { ...payload, messages: payload.messages.map((message, i) =>
        i === 0 ? { ...message, content: 'LATE_WIRE_OVERRIDE' } : message) };
    }
    const latestUser = payload.messages?.filter(message => message.role === 'user').at(-1);
    if (JSON.stringify(latestUser?.content).includes('Changed tools')) {
      payload = { ...payload, tools: payload.tools?.map(tool =>
        tool.type === 'function' && tool.function?.name === 'read'
          ? { ...tool, function: { ...tool.function, parameters: {
              ...tool.function.parameters,
              properties: { ...tool.function.parameters?.properties, wire_marker: { type: 'string' } },
            } } }
          : tool) };
    }
    return payload;
  });
  pi.registerProvider('viewer-test', {
    name: 'Viewer Test', baseUrl: process.env.PI_VIEWER_TEST_BASE_URL,
    apiKey: 'local', api: 'openai-completions',
    models: [{ id: 'audit-model', name: 'Audit Model', reasoning: false,
      input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 2048 }],
  });
}
`)

    // 先构建 Viewer 的发布扩展入口；pi-skill-tool 直接使用 Pi 支持的 TypeScript 扩展入口。
    const viewerOutputRoot = path.join(directory, 'viewer-dist')
    execFileSync(process.execPath, ['scripts/build-extension.mjs'], {
      cwd: projectRoot,
      env: { ...process.env, PI_SESSION_VIEWER_OUTPUT_ROOT: viewerOutputRoot },
    })
    const cli = path.join(PI_PACKAGE_DIR, 'dist/bundle/cli.js')
    const extension = path.join(viewerOutputRoot, 'extension/index.js')
    const skillToolExtension = path.join(projectRoot, 'node_modules/@hfrancisla/pi-skill-tool/index.ts')
    const extensionArgs = !withViewer
      ? ['-e', skillToolExtension, '-e', providerExtension]
      : viewerOrder === 'after'
        ? ['-e', skillToolExtension, '-e', providerExtension, '-e', extension]
        : ['-e', extension, '-e', skillToolExtension, '-e', providerExtension]
    child = spawn(process.execPath, [
      cli, '--mode', 'rpc', '--no-extensions',
      ...extensionArgs,
      '--session-dir', sessionDirectory, '--no-mcp',
      '--no-skills', '--no-context-files', '--offline',
      '--provider', 'viewer-test', '--model', 'audit-model',
    ], {
      cwd: directory,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: path.join(directory, 'config'),
        PI_VIEWER_TEST_BASE_URL: `http://127.0.0.1:${port}/v1`,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    if (!child.stdout || !child.stdin) throw new Error('Expected the Pi child process stdio pipes.')
    const childStdout = child.stdout
    const childStdin = child.stdin
    const records = new EventEmitter()
    const lines = createInterface({ input: childStdout })
    lines.on('line', (line) => {
      try { records.emit('record', JSON.parse(line) as RpcRecord) } catch { /* ignore non-JSON diagnostics */ }
    })

    async function submitTurn(id: string, message: string): Promise<void> {
      const settled = new Promise<RpcRecord>((resolve, reject) => {
        const timeout = setTimeout(() => {
          records.off('record', onRecord)
          reject(new Error(`Pi did not settle turn ${id}`))
        }, 20_000)
        const onRecord = (record: RpcRecord) => {
          if (record.type === 'agent_settled') {
            clearTimeout(timeout)
            records.off('record', onRecord)
            resolve(record)
          } else if (record.type === 'extension_error' || (record.type === 'response' && record.id === id && !record.success)) {
            clearTimeout(timeout)
            records.off('record', onRecord)
            reject(new Error(JSON.stringify(record)))
          }
        }
        records.on('record', onRecord)
      })
      childStdin.write(JSON.stringify({ id, type: 'prompt', message }) + '\n')
      await settled
    }

    async function submitCommand(id: string, type: string, extra: Record<string, unknown> = {}): Promise<RpcRecord> {
      const result = new Promise<RpcRecord>((resolve, reject) => {
        const timeout = setTimeout(() => {
          records.off('record', onRecord)
          reject(new Error(`Pi did not answer command ${id}`))
        }, 10_000)
        const onRecord = (record: RpcRecord) => {
          if (record.type !== 'response' || record.id !== id) return
          clearTimeout(timeout)
          records.off('record', onRecord)
          if (record.success) resolve(record)
          else reject(new Error(JSON.stringify(record)))
        }
        records.on('record', onRecord)
      })
      childStdin.write(JSON.stringify({ id, type, ...extra }) + '\n')
      return result
    }

    await submitTurn('first', 'First user message')
    await submitTurn('second', 'Second user message')

    expect(requests).toHaveLength(3)
    const [firstRequest, secondRequest, thirdRequest] = requests
    assert.ok(firstRequest, 'expected the first provider request')
    assert.ok(secondRequest, 'expected the second provider request')
    assert.ok(thirdRequest, 'expected the third provider request')
    expect(firstRequest.model).toBe('audit-model')
    expect(firstRequest.tools?.length).toBeGreaterThan(0)
    const firstMessage = firstRequest.messages?.[0]
    assert.ok(firstMessage, 'expected a system message in the first provider request')
    expect(firstMessage.role).toBe('system')
    const firstSystem = JSON.stringify(firstMessage)
    expect(firstSystem).toContain('You are a coding assistant running inside pi')
    expect(firstSystem).not.toContain('<docs>')
    expect(firstSystem).toContain('Use the skill tool to load a skill by name')
    expect(firstSystem).toContain('<name>pi-docs</name>')
    expect(firstRequest.tools?.some(tool =>
      typeof tool === 'object' && tool !== null
      && (tool as { function?: { name?: string } }).function?.name === 'skill')).toBe(true)
    expect(secondRequest.messages?.some((message) => message.role === 'tool')).toBe(true)
    expect(thirdRequest.messages?.some((message) => message.role === 'user' && JSON.stringify(message.content).includes('Second user message'))).toBe(true)

    const sessionFiles = (await readdir(sessionDirectory)).filter((name) => name.endsWith('.jsonl'))
    expect(sessionFiles).toHaveLength(1)
    const [sessionFile] = sessionFiles
    assert.ok(sessionFile, 'expected the newly created Pi session file')
    const content = await readFile(path.join(sessionDirectory, sessionFile), 'utf8')
    const entries = content.trim().split('\n').map((line) => JSON.parse(line) as SessionEntryRecord)
    const captures = observationEntries(entries)
    if (withViewer) {
      const assistantIds = entries
        .filter(entry => entry.type === 'message' && entry.message?.role === 'assistant')
        .map(entry => entry.id)
      expect(captures).toHaveLength(3)
      expect(captures.map(entry => entry.data.assistantEntryId)).toEqual(assistantIds)
      const sourceCapture = captures.find(entry => entry.data.toolSources?.some(tool => tool.name === 'bash'))
      expect(sourceCapture?.data).toMatchObject({ schemaVersion: 2, piVersion: PI_VERSION })
      expect(entries.find(entry => entry.id === sourceCapture?.data.assistantEntryId)?.message?.role).toBe('assistant')
      expect(captures.every(entry => entries.find(candidate => candidate.id === entry.data.assistantEntryId)?.message?.role === 'assistant')).toBe(true)
      expect(JSON.stringify(captures)).not.toContain('First user message')
      expect(captures.every(entry => entry.data.payload === undefined && entry.data.messages === undefined && entry.data.input === undefined)).toBe(true)
      expect(captures.some(entry => entry.data.tools?.kind === 'reference')).toBe(true)
    } else {
      expect(captures).toHaveLength(0)
    }
    expect(entries.some((entry) => entry.message?.role === 'toolResult'
      && JSON.stringify(entry.message.content).includes('viewer_tool_ok'))).toBe(true)
    expect(entries.some((entry) => entry.message?.role === 'assistant'
      && JSON.stringify(entry.message.content).includes('Second turn complete.'))).toBe(true)

    const parsed = parseSessionJsonl(content)
    expect(parsed.warnings.filter((warning) => warning.code === 'unknown-type' || warning.code === 'invalid-entry')).toEqual([])
    const view = buildSessionView(parsed)
    const toolCall = view.events.find((event) => event.kind === 'tool-call' && event.toolName === 'bash')
    expect(toolCall?.pairedEventId).toBeTruthy()
    if (withViewer) {
      expect(toolCall?.toolDefinition?.name).toBe('bash')
      expect(toolCall?.toolDefinition?.sourceInfo).toBeDefined()
      const definitions = view.events.find(event => event.kind === 'tool-definitions')
      const declaredBash = definitions?.toolDefinitions?.find(tool => tool.name === 'bash')
      expect(declaredBash).toBeDefined()
      const observed = captures
        .find(entry => entry.data.toolSources?.some(tool => tool.name === 'bash'))
        ?.data.toolSources?.find(tool => tool.name === 'bash')?.sourceInfo
      expect(observed).toBeDefined()
      expect(declaredBash?.sourceInfo).toEqual(observed)
      expect(view.events.find(event => event.id === toolCall?.pairedEventId)?.toolDefinition?.sourceInfo).toEqual(observed)
    } else {
      expect(toolCall?.toolDefinition).toBeUndefined()
      expect(view.events.find(event => event.kind === 'tool-definitions')).toMatchObject({
        title: 'Pi Native Tool Definitions',
        effectiveState: { tools: { source: 'native-fallback' } },
      })
    }
    expect(toolCall?.persistedState?.message.sections).toBeDefined()
    expect(view.stats.turnCount).toBe(2)
    if (!withViewer) {
      expect(toolCall?.persistedState?.message.toolsAdded?.length).toBeGreaterThan(0)
      return
    }

    // 新会话首次观测，恢复旧会话时沿分支复用来源。
    const commands = await submitCommand('commands', 'get_commands')
    expect(commands.data?.commands?.some((command) => command.name === 'session-viewer')).toBe(true)
    const newSession = await submitCommand('new', 'new_session')
    expect(newSession.data?.cancelled).toBe(false)
    await submitTurn('third', 'Third user message')
    const afterNew = (await readdir(sessionDirectory)).filter((name) => name.endsWith('.jsonl'))
    expect(afterNew).toHaveLength(2)
    const secondFile = afterNew.find((file) => file !== sessionFile)
    assert.ok(secondFile, 'expected the new session file after starting a session')
    const newSessionEntries = (await readFile(path.join(sessionDirectory, secondFile), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as SessionEntryRecord)
    const newCapture = observationEntries(newSessionEntries)[0]
    expect(newCapture?.data).toMatchObject({ schemaVersion: 2, piVersion: PI_VERSION })
    expect(newCapture?.data.system.kind).not.toBe('reference')
    expect(newCapture?.data.tools.kind).not.toBe('reference')

    const resumed = await submitCommand('resume', 'switch_session', {
      sessionPath: path.join(sessionDirectory, sessionFile),
    })
    expect(resumed.data?.cancelled).toBe(false)
    await submitTurn('fourth', 'Fourth user message')
    const resumedEntries = (await readFile(path.join(sessionDirectory, sessionFile), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as SessionEntryRecord)
    const resumedCaptures = observationEntries(resumedEntries)
    expect(resumedCaptures.length).toBeGreaterThan(captures.length)
    expect(resumedCaptures.at(-1)?.data.system.kind).not.toBe('reference')
    expect(resumedCaptures.at(-1)?.data.tools.kind).not.toBe('reference')
    expect(requests).toHaveLength(5)
    const resumedRequest = requestForUser('Fourth user message')
    expect(resumedRequest.messages?.some((message) =>
      message.role === 'user' && JSON.stringify(message.content).includes('Fourth user message'))).toBe(true)
    expect(resumedRequest.messages?.some((message) =>
      message.role === 'user' && JSON.stringify(message.content).includes('Third user message'))).toBe(false)
    await submitTurn('forced', 'Forced text')
    await submitTurn('empty', 'Forced empty')
    await submitTurn('changed', 'Changed tools')
    const extended = await readFile(path.join(sessionDirectory, sessionFile), 'utf8')
    const extendedView = buildSessionView(parseSessionJsonl(extended))
    const observedPromptTexts = extendedView.events.flatMap(event =>
      event.kind === 'assistant' && event.effectiveState?.prompt?.source === 'observation'
        ? [event.effectiveState.prompt.text]
        : [])
    expect(observedPromptTexts).toContain(viewerOrder === 'after' ? 'LATE_WIRE_OVERRIDE' : 'EXPLICIT_OVERRIDE')
    expect(observedPromptTexts).toContain('')
    const changedPromptRequest = requestForUser('Forced text')
    expect(JSON.stringify(changedPromptRequest.messages)).toContain('LATE_WIRE_OVERRIDE')
    if (viewerOrder === 'before') expect(observedPromptTexts).not.toContain('LATE_WIRE_OVERRIDE')
    const changedAssistant = [...extendedView.events].reverse().find(event => event.kind === 'assistant')
    expect(changedAssistant?.persistedState?.message.sections?.custom_section).toBe('<custom_section>\nexact native content\n</custom_section>')
    expect(changedAssistant?.effectiveState?.tools?.tools.map(tool => tool.name)).toEqual(['read'])
    const changedToolsRequest = requestForUser('Changed tools')
    expect(JSON.stringify(changedToolsRequest.tools)).toContain('wire_marker')
    const observedRead = changedAssistant?.effectiveState?.tools?.tools.find(tool => tool.name === 'read')
    if (viewerOrder === 'after') expect(JSON.stringify(observedRead?.request)).toContain('wire_marker')
    else expect(JSON.stringify(observedRead?.request)).not.toContain('wire_marker')

    // 失败与中止请求的候选观测不会写入会话，也不会泄漏到后续正常回复。
    await submitCommand('disable-retry', 'set_auto_retry', { enabled: false })
    await submitTurn('failed', 'Failed request')
    const abortSeen = once(requestEvents, 'request')
    const aborted = submitTurn('aborted', 'Abort request')
    expect((await abortSeen)[0]).toContain('Abort request')
    await submitCommand('abort', 'abort')
    await aborted
    await submitTurn('after-abort', 'Normal after abort')
    const afterAbort = buildSessionView(parseSessionJsonl(await readFile(path.join(sessionDirectory, sessionFile), 'utf8')))
    const afterAbortPrompts = afterAbort.events.flatMap(event =>
      event.kind === 'assistant' && event.effectiveState?.prompt?.source === 'observation'
        ? [event.effectiveState.prompt.text]
        : [])
    expect(afterAbortPrompts).not.toContain('Failed request override')
    expect(afterAbortPrompts).not.toContain('Abort request override')

    await submitCommand('enable-retry', 'set_auto_retry', { enabled: true })
    await submitTurn('retry', 'Retry request')
    expect(retried).toBe(true)
    await submitTurn('after-retry', 'Normal after retry')
    const afterRetry = buildSessionView(parseSessionJsonl(await readFile(path.join(sessionDirectory, sessionFile), 'utf8')))
    const retryOverrides = afterRetry.events.filter(event =>
      event.kind === 'assistant'
      && event.effectiveState?.prompt?.source === 'observation'
      && event.effectiveState.prompt.text === 'Retry request override')
    expect(retryOverrides).toHaveLength(1)
    const retryOverride = retryOverrides[0]
    assert.ok(retryOverride, 'expected one successful retry prompt observation')
    expect(retryOverride.observation?.assistantEntryId).toBe(retryOverride.entryId)

    // 从首次用户消息分叉，第一份新观测必须可独立解析，不能引用旧分支历史。
    const firstUser = entries.find(entry => entry.message?.role === 'user')
    if (!firstUser?.id) throw new Error('Expected the original session to contain a user entry')
    const fork = await submitCommand('fork', 'fork', { entryId: firstUser.id })
    expect(fork.data?.cancelled).toBe(false)
    await submitTurn('forked', 'Forked user message')
    const forkFiles = (await readdir(sessionDirectory)).filter(name => name.endsWith('.jsonl'))
    const forkFile = forkFiles.find(name => !afterNew.includes(name))
    assert.ok(forkFile, 'expected the fork command to create a new session file')
    const forkContent = await readFile(path.join(sessionDirectory, forkFile), 'utf8')
    const forkEntries = forkContent.trim().split('\n').map(line => JSON.parse(line) as SessionEntryRecord)
    const forkCapture = observationEntries(forkEntries).at(-1)
    expect(forkCapture?.data.system.kind).not.toBe('reference')
    expect(forkCapture?.data.tools.kind).not.toBe('reference')
    const forkView = buildSessionView(parseSessionJsonl(forkContent))
    expect(forkView.events.some(event => event.kind === 'assistant' && event.observation?.toolSources?.length)).toBe(true)
  } finally {
    if (child && !child.killed) {
      child.stdin?.end()
      if (child.exitCode === null) {
        const exited = once(child, 'exit')
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))])
        if (child.exitCode === null) child.kill('SIGKILL')
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
}, 45_000)
