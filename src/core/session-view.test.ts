import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import { parseSessionJsonl } from './session-parser'
import { buildSessionView, primaryEventForEntry } from './session-view'
import type { ContextProjection } from './types'

function jsonl(...lines: unknown[]): string {
  return lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n')
}

const header = {
  type: 'session',
  version: 3,
  id: 'session-1',
  timestamp: '2026-01-01T10:00:00.000Z',
  cwd: '/work/demo',
}

function entry(id: string, parentId: string | null, timestamp: string, message: unknown) {
  return { type: 'message', id, parentId, timestamp, message }
}

describe('buildSessionView', () => {
  it('按字段解析实际请求观测、同分支引用、Unknown 与明确空值', () => {
    const nativeTool = { name: 'read', description: 'native read', parameters: { type: 'object', properties: {} } }
    const observedTool = {
      name: 'read',
      description: 'wire read',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      request: {
        type: 'function',
        function: {
          name: 'read',
          description: 'wire read',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
          strict: false,
        },
      },
    }
    const observation = (
      id: string,
      parentId: string,
      timestamp: string,
      anchorEntryId: string,
      assistantEntryId: string,
      system: unknown,
      tools: unknown,
      toolSources?: unknown[],
    ) => ({
      type: 'custom', id, parentId, timestamp, customType: 'pi-session-viewer.observation',
      data: {
        schemaVersion: 2, piVersion: '1.7.0', anchorEntryId, assistantEntryId,
        system, tools, ...(toolSources ? { toolSources } : {}),
      },
    })
    const source = jsonl(
      header,
      entry('s', null, '2026-01-01T10:00:00.500Z', {
        role: 'system', timestamp: 1, content: 'native prompt', toolsAdded: [nativeTool],
      }),
      entry('u1', 's', '2026-01-01T10:00:01.000Z', { role: 'user', content: 'one' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
        role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }],
      }),
      observation(
        'o1', 'a1', '2026-01-01T10:00:02.100Z', 'u1', 'a1',
        { kind: 'value', value: [{ role: 'developer', text: 'wire prompt' }] },
        { kind: 'value', value: [observedTool] },
        [{ name: 'read', sourceInfo: { path: '/ext/read.ts', source: 'local' } }],
      ),
      entry('u2', 'o1', '2026-01-01T10:00:03.000Z', { role: 'user', content: 'two' }),
      entry('a2', 'u2', '2026-01-01T10:00:04.000Z', { role: 'assistant', content: [{ type: 'text', text: 'two' }] }),
      observation(
        'o2', 'a2', '2026-01-01T10:00:04.100Z', 'u2', 'a2',
        { kind: 'reference', entryId: 'o1' },
        { kind: 'unknown' },
      ),
      entry('u3', 'o2', '2026-01-01T10:00:05.000Z', { role: 'user', content: 'three' }),
      entry('a3', 'u3', '2026-01-01T10:00:06.000Z', { role: 'assistant', content: [{ type: 'text', text: 'three' }] }),
      observation(
        'o3', 'a3', '2026-01-01T10:00:06.100Z', 'u3', 'a3',
        { kind: 'value', value: [] },
        { kind: 'value', value: [] },
      ),
    )

    const view = buildSessionView(parseSessionJsonl(source), 'o3')
    const event = (entryId: string) => view.events.find(candidate => candidate.entryId === entryId && candidate.kind === 'assistant')
      ?? view.events.find(candidate => candidate.entryId === entryId && candidate.kind === 'tool-call')
    expect(event('a1')?.effectiveState?.prompt).toMatchObject({
      text: 'wire prompt',
      source: 'observation',
      instructions: [{ role: 'developer', text: 'wire prompt' }],
    })
    expect(event('a1')?.effectiveState?.prompt?.composition).toEqual([
      { kind: 'instruction', role: 'developer', text: 'wire prompt', instructionIndex: 0 },
    ])
    expect(event('a1')?.effectiveState?.tools?.tools).toEqual([
      { ...observedTool, sourceInfo: { path: '/ext/read.ts', source: 'local' } },
    ])
    expect(view.events.find(candidate => candidate.entryId === 'a1' && candidate.kind === 'tool-call')?.toolDefinition)
      .toEqual({ ...observedTool, sourceInfo: { path: '/ext/read.ts', source: 'local' } })

    expect(event('a2')?.effectiveState?.prompt?.text).toBe('wire prompt')
    expect(event('a2')?.effectiveState?.tools).toMatchObject({
      source: 'native-fallback',
      tools: [{ name: 'read', description: 'native read' }],
    })
    expect(event('a3')?.effectiveState?.prompt?.text).toBe('')
    expect(event('a3')?.effectiveState?.tools?.tools).toEqual([])

    const requestPromptEvents = view.events.filter(candidate =>
      candidate.kind === 'system-prompt' && candidate.title === 'System Prompt')
    expect(requestPromptEvents.map(candidate => candidate.content)).toEqual(['wire prompt', ''])
    const requestToolEvents = view.events.filter(candidate =>
      candidate.kind === 'tool-definitions' && candidate.title === 'Tool Definitions')
    expect(requestToolEvents.map(candidate => candidate.toolDefinitions?.map(tool => tool.name))).toEqual([['read'], []])
    const fallbackTools = view.events.find(candidate =>
      candidate.entryId === 'a2' && candidate.kind === 'tool-definitions')
    expect(fallbackTools).toMatchObject({
      title: 'Pi Native Tool Definitions',
      raw: expect.objectContaining({ type: 'message', id: 's' }),
    })
    expect(view.turns[0]).toMatchObject({ id: 'turn-setup', index: 0 })
    const [setupTurn, firstUserTurn] = view.turns
    assert.ok(setupTurn, 'expected a session setup turn')
    assert.ok(firstUserTurn, 'expected the first user turn')
    const firstUserEvent = firstUserTurn.events[0]
    assert.ok(firstUserEvent, 'expected the first event in the user turn')
    expect(setupTurn.events.map(candidate => candidate.kind)).toEqual(['system-prompt', 'tool-definitions'])
    expect(firstUserEvent).toMatchObject({ kind: 'user', entryId: 'u1' })
    expect(view.events.filter(candidate => candidate.entryId === 'a3').map(candidate => candidate.kind))
      .toEqual(['system-prompt', 'tool-definitions', 'assistant'])
  })

  it('按实际请求逐分区验证，developer 角色和单个分区删除不影响其余分区', () => {
    const source = jsonl(
      header,
      entry('s', null, '2026-01-01T10:00:00.500Z', {
        role: 'system',
        timestamp: 1,
        content: '',
        sections: { preamble: 'Base', docs: 'Docs', skills: 'Skills' },
      }),
      entry('u', 's', '2026-01-01T10:00:01.000Z', { role: 'user', content: 'go' }),
      entry('a', 'u', '2026-01-01T10:00:02.000Z', {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
      }),
      {
        type: 'custom',
        id: 'o',
        parentId: 'a',
        timestamp: '2026-01-01T10:00:02.100Z',
        customType: 'pi-session-viewer.observation',
        data: {
          schemaVersion: 2,
          piVersion: '1.7.0',
          anchorEntryId: 'u',
          assistantEntryId: 'a',
          system: { kind: 'value', value: [{ role: 'developer', text: 'Base\n\nSkills' }] },
          tools: { kind: 'unknown' },
        },
      },
    )

    const event = buildSessionView(parseSessionJsonl(source), 'o').events
      .find(candidate => candidate.entryId === 'a' && candidate.kind === 'assistant')
    expect(event?.effectiveState?.prompt).toMatchObject({
      source: 'observation',
      instructions: [{ role: 'developer', text: 'Base\n\nSkills' }],
    })
    expect(event?.effectiveState?.prompt?.composition
      .filter(part => part.kind === 'section').map(part => part.name)).toEqual(['preamble', 'skills'])
    expect(event?.effectiveState?.prompt?.composition
      .map(part => part.text).join('')).toBe('Base\n\nSkills')
  })

  it('损坏、未来或二级引用按字段回退原生状态，不污染另一字段的可靠观测', () => {
    const source = jsonl(
      header,
      entry('s', null, '2026-01-01T10:00:00.500Z', {
        role: 'system', timestamp: 1, content: 'native prompt',
        toolsAdded: [{ name: 'read', description: 'native read', parameters: { type: 'object', properties: {} } }],
      }),
      entry('u1', 's', '2026-01-01T10:00:01.000Z', { role: 'user', content: 'one' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', { role: 'assistant', content: [{ type: 'text', text: 'one' }] }),
      {
        type: 'custom', id: 'o1', parentId: 'a1', timestamp: '2026-01-01T10:00:02.100Z', customType: 'pi-session-viewer.observation',
        data: {
          schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u1', assistantEntryId: 'a1',
          system: { kind: 'value', value: [{ role: 'system', text: 'observed one' }] },
          tools: { kind: 'unknown' },
        },
      },
      entry('u2', 'o1', '2026-01-01T10:00:03.000Z', { role: 'user', content: 'two' }),
      entry('a2', 'u2', '2026-01-01T10:00:04.000Z', { role: 'assistant', content: [{ type: 'text', text: 'two' }] }),
      {
        type: 'custom', id: 'o2', parentId: 'a2', timestamp: '2026-01-01T10:00:04.100Z', customType: 'pi-session-viewer.observation',
        data: {
          schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u2', assistantEntryId: 'a2',
          system: { kind: 'reference', entryId: 'o3' },
          tools: { kind: 'value', value: [] },
        },
      },
      entry('u3', 'o2', '2026-01-01T10:00:05.000Z', { role: 'user', content: 'three' }),
      entry('a3', 'u3', '2026-01-01T10:00:06.000Z', { role: 'assistant', content: [{ type: 'text', text: 'three' }] }),
      {
        type: 'custom', id: 'o3', parentId: 'a3', timestamp: '2026-01-01T10:00:06.100Z', customType: 'pi-session-viewer.observation',
        data: {
          schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u3', assistantEntryId: 'a3',
          system: { kind: 'reference', entryId: 'o1' },
          tools: { kind: 'unknown' },
        },
      },
      entry('u4', 'o3', '2026-01-01T10:00:07.000Z', { role: 'user', content: 'four' }),
      entry('a4', 'u4', '2026-01-01T10:00:08.000Z', { role: 'assistant', content: [{ type: 'text', text: 'four' }] }),
      {
        type: 'custom', id: 'o4', parentId: 'a4', timestamp: '2026-01-01T10:00:08.100Z', customType: 'pi-session-viewer.observation',
        data: {
          schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u4', assistantEntryId: 'a4',
          system: { kind: 'reference', entryId: 'o3' },
          tools: { kind: 'unknown' },
        },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source), 'o4')
    const assistant = (id: string) => view.events.find(event => event.entryId === id && event.kind === 'assistant')
    expect(assistant('a2')?.effectiveState?.prompt).toMatchObject({ text: 'native prompt', source: 'native-fallback' })
    expect(assistant('a2')?.effectiveState?.tools).toMatchObject({ tools: [], source: 'observation' })
    expect(assistant('a3')?.effectiveState?.prompt).toMatchObject({ text: 'observed one', source: 'observation' })
    expect(assistant('a4')?.effectiveState?.prompt).toMatchObject({ text: 'native prompt', source: 'native-fallback' })
  })

  it('restores a linear path, pairs tool calls with results, and calculates view stats', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', {
        role: 'user', timestamp: 1_767_261_601_000, content: '检查构建失败',
      }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
        role: 'assistant',
        timestamp: 1_767_261_602_000,
        provider: 'demo',
        model: 'model-a',
        content: [
          { type: 'thinking', thinking: '需要先运行测试。' },
          { type: 'text', text: '我先检查测试输出。' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'npm test' } },
        ],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:04.500Z', {
        role: 'toolResult', timestamp: 1_767_261_604_500, toolCallId: 'call-1', toolName: 'bash', isError: false,
        content: [{ type: 'text', text: '3 tests passed' }],
      }),
      entry('a2', 'r1', '2026-01-01T10:00:05.000Z', {
        role: 'assistant', timestamp: 1_767_261_605_000, content: [{ type: 'text', text: '测试已经通过。' }],
      }),
    )

    const session = parseSessionJsonl(source, 'fixture.jsonl')
    const view = buildSessionView(session, session.currentLeafId)
    const call = view.events.find((event) => event.kind === 'tool-call')
    const result = view.events.find((event) => event.kind === 'tool-result')

    expect(session.warnings).toEqual([])
    expect(view.stats.turnCount).toBe(1)
    expect(view.stats.entryCount).toBe(4)
    expect(view.stats.startedAt).toBe('2026-01-01T10:00:00.000Z')
    expect(view.stats.endedAt).toBe('2026-01-01T10:00:05.000Z')
    expect(view.stats.elapsedMs).toBe(5_000)
    expect(view.turns).toHaveLength(1)
    expect(view.events.map((event) => event.kind)).toEqual([
      'user', 'thinking', 'assistant', 'tool-call', 'tool-result', 'assistant',
    ])
    expect(view.events[0]?.persistedState).toBeUndefined()
    expect(call?.pairedEventId).toBe(result?.id)
    expect(result?.pairedEventId).toBe(call?.id)
    expect(result?.gapMs).toBe(2_500)

    const thinking = view.events.find((event) => event.kind === 'thinking')
    const assistant = view.events.find((event) => event.kind === 'assistant')
    expect(thinking?.raw).toBe(assistant?.raw)
    expect(call?.raw).toBe(assistant?.raw)
    expect(thinking?.model).toEqual({ provider: 'demo', id: 'model-a' })
    expect(call?.model).toEqual({ provider: 'demo', id: 'model-a' })

  })

  it('preserves Pi tool-call argument parse failures instead of showing an empty object as valid input', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'run it' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
        role: 'assistant',
        content: [{
          type: 'toolCall',
          id: 'bad-args',
          name: 'bash',
          arguments: {},
          argumentsError: 'Unexpected token\n\nReceived arguments:\n{"command":',
        }],
      }),
    )

    const call = buildSessionView(parseSessionJsonl(source, 'fixture.jsonl'))
      .events.find((event) => event.kind === 'tool-call')
    expect(call?.content).toContain('Arguments error:\nUnexpected token')
    expect(call?.content).toContain('Received arguments:\n{"command":')
  })

  it('counts only native entries on the selected branch and excludes Viewer coverage records', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'root' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'root answer' }] }),
      { type: 'custom', id: 'obs', parentId: 'a1', timestamp: '2026-01-01T10:00:02.100Z', customType: 'pi-session-viewer.observation', data: { schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u1', assistantEntryId: 'a1', system: { kind: 'unknown' }, tools: { kind: 'unknown' } } },
      entry('u2', 'obs', '2026-01-01T10:00:03.000Z', { role: 'user', content: 'main' }),
      entry('a2', 'u2', '2026-01-01T10:00:04.000Z', { role: 'assistant', content: [{ type: 'text', text: 'main answer' }] }),
      entry('branch', 'a1', '2026-01-01T10:00:03.500Z', { role: 'user', content: 'branch' }),
    )

    const session = parseSessionJsonl(source, 'fixture.jsonl')
    expect(buildSessionView(session, 'a2').stats.entryCount).toBe(4)
    expect(buildSessionView(session, 'branch').stats.entryCount).toBe(3)
  })

  it('exposes Pi-native usage instead of inventing per-message token counts', () => {
    const usage = {
      input: 120, output: 30, cacheRead: 400, cacheWrite: 20, cacheWrite1h: 5,
      reasoning: 7, imageOutput: 11, totalTokens: 570,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
    }
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'go' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
        role: 'assistant', stopReason: 'stop', usage,
        content: [{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'done' }],
      }),
      { type: 'usage', id: 'warm', parentId: 'a1', timestamp: '2026-01-01T10:00:03.000Z', kind: 'cache_warm', provider: 'demo', model: 'm', usage },
    )
    const view = buildSessionView(parseSessionJsonl(source, 'fixture.jsonl'), 'warm')
    expect(view.events.filter(event => event.entryId === 'a1').every(event => event.usage?.totalTokens === 570)).toBe(true)
    const warm = view.events.find(event => event.entryId === 'warm')
    expect(warm?.usage).toMatchObject({
      cacheWrite1h: 5,
      reasoning: 7,
      imageOutput: 11,
      cost: { total: 0.01 },
    })
    expect(warm?.content).toContain('reasoning=7, imageOutput=11')
    expect(warm?.content).toContain('cacheWrite1h=5')
  })

  it('rejects incomplete or invalid Pi-native usage instead of inventing missing values', () => {
    const valid = {
      input: 120, output: 30, cacheRead: 400, cacheWrite: 20, totalTokens: 570,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
    }
    const invalidUsage = [
      { ...valid, totalTokens: undefined },
      { ...valid, input: -1 },
      { ...valid, reasoning: -1 },
      { ...valid, cost: { ...valid.cost, cacheWrite: undefined } },
      { ...valid, cost: { ...valid.cost, total: -0.01 } },
      { ...valid, cost: { ...valid.cost, totalFromProvider: 'yes' } },
    ]

    for (const [index, usage] of invalidUsage.entries()) {
      const source = jsonl(
        header,
        entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'go' }),
        entry(`a${index}`, 'u1', '2026-01-01T10:00:02.000Z', {
          role: 'assistant',
          stopReason: 'stop',
          usage,
          content: [{ type: 'text', text: 'done' }],
        }),
      )
      const assistant = buildSessionView(parseSessionJsonl(source, 'fixture.jsonl'))
        .events.find(event => event.kind === 'assistant')
      expect(assistant?.usage).toBeUndefined()
    }
  })

  it('缺少请求观测时只在请求槽位展示明确标识的 Pi Native fallback', () => {
    const source = jsonl(
      header,
      entry('s1', null, '2026-01-01T10:00:00.500Z', {
        role: 'system', timestamp: 1,
        content: '',
        sections: { preamble: 'You are a coding agent.', tools: '<tools>\n- read: Read files\n</tools>', optional_note: 'Remove me' },
        toolsAdded: [
          { name: 'read', description: 'Read files', parameters: {} },
          { name: 'bash', description: 'Run commands', parameters: {} },
        ],
      }),
      entry('u1', 's1', '2026-01-01T10:00:01.000Z', { role: 'user', content: 'First turn' }),
      entry('s2', 'u1', '2026-01-01T10:00:01.500Z', {
        role: 'system', timestamp: 2, content: '',
        sections: { addendum: 'Never delete files.', optional_note: null },
        toolsAdded: [{ name: 'grep', description: 'Search text', parameters: {} }],
        toolsRemoved: [{ name: 'obsolete_tool' }],
      }),
      entry('a1', 's2', '2026-01-01T10:00:02.000Z', {
        role: 'assistant',
        content: [{ type: 'text', text: 'Understood.' }],
      }),
    )

    const events = buildSessionView(parseSessionJsonl(source)).events
    const prompt = events.find((event) => event.entryId === 'a1' && event.kind === 'system-prompt')
    const tools = events.find((event) => event.entryId === 'a1' && event.kind === 'tool-definitions')
    expect(prompt).toMatchObject({ title: 'Pi Native Prompt' })
    expect(prompt?.effectiveState?.prompt?.source).toBe('native-fallback')
    expect(tools).toMatchObject({ title: 'Pi Native Tool Definitions' })
    expect(tools?.effectiveState?.tools?.source).toBe('native-fallback')
    expect(events.find((event) => event.entryId === 'a1' && event.kind === 'assistant')?.toolDefinition).toBeUndefined()
    expect(events.some((event) => ['s1', 's2'].includes(event.entryId))).toBe(false)
  })

  it('keeps historical leaves and builds the requested branch', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: '选择方案' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', { role: 'assistant', content: [{ type: 'text', text: '共同起点' }] }),
      entry('old', 'a1', '2026-01-01T10:00:03.000Z', { role: 'assistant', content: [{ type: 'text', text: '旧分支' }] }),
      entry('new', 'a1', '2026-01-01T10:00:04.000Z', { role: 'assistant', content: [{ type: 'text', text: '当前分支' }] }),
    )

    const session = parseSessionJsonl(source)
    const oldBranch = buildSessionView(session, 'old')
    const currentBranch = buildSessionView(session, session.currentLeafId)

    expect(session.currentLeafId).toBe('new')
    expect(session.branches).toHaveLength(2)
    expect(session.branches[0]).toMatchObject({ leafId: 'new', isCurrent: true, label: 'Current branch' })
    expect(oldBranch.events.at(-1)?.content).toBe('旧分支')
    expect(currentBranch.events.at(-1)?.content).toBe('当前分支')
  })

  it('keeps distinct child Sessions when result items share an outer runId', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Start a worker group' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { task: 'Parallel work' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent', content: 'Workers completed',
        details: {
          runId: 'batch-1',
          results: [
            {
              agent: 'worker-a', sessionFile: 'subagent-artifacts/worker-a.jsonl',
              artifactPaths: { jsonlPath: 'subagent-artifacts/worker-a-artifact.jsonl' },
            },
            {
              agent: 'worker-b', sessionFile: 'subagent-artifacts/worker-b.jsonl',
              artifactPaths: { jsonlPath: 'subagent-artifacts/worker-b-artifact.jsonl' },
            },
            {
              agent: 'worker-a-duplicate', sessionFile: 'subagent-artifacts/worker-a.jsonl',
              artifactPaths: { jsonlPath: 'subagent-artifacts/worker-a-artifact.jsonl' },
            },
          ],
          artifacts: {
            files: [
              { jsonlPath: 'subagent-artifacts/worker-a-artifact.jsonl' },
              { jsonlPath: 'subagent-artifacts/worker-b-artifact.jsonl' },
            ],
          },
        },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source))
    const call = view.events.find((event) => event.kind === 'tool-call')
    const result = view.events.find((event) => event.kind === 'tool-result')

    expect(call?.subagent?.targetFile).toBe('subagent-artifacts/worker-a.jsonl')
    expect(call?.subagents?.map((reference) => reference.targetFile)).toEqual([
      'subagent-artifacts/worker-a.jsonl',
      'subagent-artifacts/worker-b.jsonl',
    ])
    expect(result?.subagent).toBeUndefined()
  })

  it('counts one child Session when its artifact JSONL is also listed', () => {
    const sessionFile = '--project--/2026-10-21T06-19-19-982Z_01a15d1d/run-0/session.jsonl'
    const artifactPath = '--project--/subagent-artifacts/de5fc68b_delegate_0.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Start one subagent' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { agent: 'delegate', task: 'Complete one task' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent', content: 'Child completed',
        details: {
          mode: 'single',
          runId: 'de5fc68b-7e42-471f-ad0e-9c10bb39650e',
          results: [{
            agent: 'delegate',
            sessionFile,
            artifactPaths: { jsonlPath: artifactPath },
          }],
          artifacts: { files: [{ jsonlPath: artifactPath }] },
        },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source, '--project--/parent.jsonl'))
    const call = view.events.find((event) => event.kind === 'tool-call')
    const result = view.events.find((event) => event.kind === 'tool-result')

    expect(call?.subagent?.agentName).toBe('delegate')
    expect(call?.subagent?.targetFile).toBe(sessionFile)
    expect(call?.subagents).toBeUndefined()
    expect(result?.subagent).toBeUndefined()
  })

  it('does not infer additional children from unmatched artifact files when results identify a child', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Start one subagent' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { agent: 'delegate', task: 'Complete one task' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent', content: 'Child completed',
        details: {
          mode: 'single',
          runId: 'single-run',
          results: [{ agent: 'delegate', sessionFile: '--project--/run-0/session.jsonl' }],
          artifacts: { files: [{ jsonlPath: '--project--/subagent-artifacts/unmatched.jsonl' }] },
        },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source, '--project--/parent.jsonl'))
    const call = view.events.find((event) => event.kind === 'tool-call')
    const result = view.events.find((event) => event.kind === 'tool-result')

    expect(call?.subagent?.agentName).toBe('delegate')
    expect(call?.subagent?.targetFile).toBe('--project--/run-0/session.jsonl')
    expect(call?.subagents).toBeUndefined()
    expect(result?.subagent).toBeUndefined()
  })

  it('links asynchronous subagent notifications to their tool call by runId', () => {
    const runId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childSession = `/home/user/.pi/agent/sessions/--project--/parent/${runId}/run-0/session.jsonl`
    const sourceName = '/home/user/.pi/agent/sessions/--project--/parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', {
        role: 'user', content: 'Start an asynchronous subagent',
      }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{
          type: 'toolCall', id: 'call-async', name: 'subagent',
          arguments: { agent: 'worker', task: 'Inspect the change' },
        }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-async', toolName: 'subagent',
        content: [{ type: 'text', text: 'Worker launched' }],
        details: { runId, toolCallId: 'call-async', results: [] },
      }),
      {
        type: 'custom_message', customType: 'subagent-notify', id: 'n1', parentId: 'r1',
        timestamp: '2026-01-01T10:00:03.000Z',
        content: `Worker session: ${childSession}`,
        details: {
          runs: [{
            agent: 'worker', status: 'completed', runId,
            sessionLabel: 'worker: Inspect the change', sessionValue: childSession,
          }],
        },
      },
      {
        type: 'custom_message', customType: 'unrelated-event', id: 'n2', parentId: 'n1',
        timestamp: '2026-01-01T10:00:04.000Z',
        content: 'An unrelated path is not a subagent reference.',
        details: {
          runs: [{
            agent: 'unrelated', runId,
            sessionValue: `/home/user/.pi/agent/sessions/--project--/unrelated/${runId}/session.jsonl`,
          }],
        },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')
    const resultEvent = view.events.find((event) => event.kind === 'tool-result')

    expect(callEvent?.subagent).toMatchObject({
      targetFile: `--project--/parent/${runId}/run-0/session.jsonl`,
      agentName: 'worker',
      sessionName: 'worker: Inspect the change',
      runId,
    })
    expect(callEvent?.subagents).toBeUndefined()
    expect(resultEvent?.subagent).toBeUndefined()
  })

  it('links workflow child Sessions to the invoking tool call', () => {
    const workflowRunId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childRuns = [
      { runId: '11111111-1111-4111-8111-111111111111', workflowKey: 'inspect-readme', agent: 'scout', status: 'completed' },
      { runId: '22222222-2222-4222-8222-222222222222', workflowKey: 'inspect-package', agent: 'delegate', status: 'completed' },
    ]
    const sourceName = '/home/user/.pi/agent/sessions/--project--/parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run a workflow' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-workflow', name: 'subagent', arguments: { workflow: true } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-workflow', toolName: 'subagent', content: 'Workflow completed',
        details: { mode: 'workflow', runId: workflowRunId, toolCallId: 'call-workflow', results: [], workflowChildren: { children: [] } },
      }),
      {
        type: 'custom_message', customType: 'subagent-notify', id: 'n1', parentId: 'r1',
        timestamp: '2026-01-01T10:00:03.000Z', content: 'Workflow completed',
        details: {
          runs: [{
            agent: 'workflow', status: 'completed', runId: workflowRunId, workflowRunId,
            childRuns,
            childOutputs: childRuns.map((child) => ({
              ...child,
              outputArtifactPath: `/home/user/.pi/agent/sessions/--project--/subagent-artifacts/${child.runId}_${child.agent}_output.md`,
            })),
          }],
        },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')
    const resultEvent = view.events.find((event) => event.kind === 'tool-result')

    expect(callEvent?.subagents?.map((reference) => [reference.agentName, reference.targetFile])).toEqual([
      ['scout', '--project--/subagent-artifacts/11111111-1111-4111-8111-111111111111_scout_transcript.jsonl'],
      ['delegate', '--project--/subagent-artifacts/22222222-2222-4222-8222-222222222222_delegate_transcript.jsonl'],
    ])
    const firstChildRun = childRuns[0]
    assert.ok(firstChildRun, 'expected the scout child run')
    expect(callEvent?.subagent).toMatchObject({ runId: firstChildRun.runId, sessionName: 'inspect-readme' })
    expect(resultEvent?.subagent).toBeUndefined()
    expect(resultEvent?.subagents).toBeUndefined()
  })

  it('links workflow child inventory from the tool result without a completion notice', () => {
    const workflowRunId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const children = [
      { childId: 'inspect-readme', runId: '11111111-1111-4111-8111-111111111111', agent: 'scout', sessionName: 'inspect-readme', state: 'completed' },
      { childId: 'inspect-package', runId: '22222222-2222-4222-8222-222222222222', agent: 'delegate', sessionName: 'inspect-package', state: 'completed' },
    ]
    const sourceName = '/home/user/.pi/agent/sessions/--project--/parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run a workflow' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-workflow', name: 'subagent', arguments: { workflow: true } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-workflow', toolName: 'subagent', content: 'Workflow completed',
        details: {
          mode: 'workflow', runId: workflowRunId, toolCallId: 'call-workflow', results: [],
          workflowChildren: {
            version: 1, parentToolCallId: 'call-workflow', workflowRunId, inventoryComplete: true,
            workflowState: 'completed', children,
          },
        },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')

    expect(callEvent?.subagents?.map((reference) => [reference.agentName, reference.targetFile])).toEqual([
      ['scout', '--project--/subagent-artifacts/11111111-1111-4111-8111-111111111111_scout_transcript.jsonl'],
      ['delegate', '--project--/subagent-artifacts/22222222-2222-4222-8222-222222222222_delegate_transcript.jsonl'],
    ])
  })

  it('does not duplicate a runnable result path with its workflow transcript mirror', () => {
    const workflowRunId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childRunId = '11111111-1111-4111-8111-111111111111'
    const sourceName = '/home/user/.pi/agent/sessions/--project--/parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run a workflow' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-workflow', name: 'subagent', arguments: { workflow: true } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-workflow', toolName: 'subagent', content: 'Workflow completed',
        details: {
          mode: 'workflow', runId: workflowRunId, toolCallId: 'call-workflow',
          results: [{
            agent: 'scout', runId: childRunId, sessionName: 'inspect-readme',
            sessionFile: `/home/user/.pi/agent/sessions/--project--/parent/${childRunId}/run-0/session.jsonl`,
          }],
          workflowChildren: {
            version: 1, parentToolCallId: 'call-workflow', workflowRunId, inventoryComplete: true,
            workflowState: 'completed',
            children: [{ childId: 'inspect-readme', runId: childRunId, agent: 'scout', sessionName: 'inspect-readme', state: 'completed' }],
          },
        },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')

    expect(callEvent?.subagent?.targetFile).toBe(`--project--/parent/${childRunId}/run-0/session.jsonl`)
    expect(callEvent?.subagents).toBeUndefined()
  })

  it('resolves workflow transcript fallbacks relative to an absolute parent source path', () => {
    const workflowRunId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childRun = { runId: '11111111-1111-4111-8111-111111111111', agent: 'scout', sessionName: 'inspect-readme' }
    const sourceName = '/home/user/.pi/agent/sessions/--project--/parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run a workflow' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-workflow', name: 'subagent', arguments: { workflow: true } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-workflow', toolName: 'subagent', content: 'Workflow completed',
        details: { mode: 'workflow', runId: workflowRunId, toolCallId: 'call-workflow', results: [] },
      }),
      {
        type: 'custom_message', customType: 'subagent-notify', id: 'n1', parentId: 'r1',
        timestamp: '2026-01-01T10:00:03.000Z', content: 'Workflow completed',
        details: { runs: [{ agent: 'workflow', runId: workflowRunId, childRuns: [childRun] }] },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')

    expect(callEvent?.subagent?.targetFile).toBe(
      '--project--/subagent-artifacts/11111111-1111-4111-8111-111111111111_scout_transcript.jsonl',
    )
  })

  it('does not duplicate an inventory child for a root-level parent with a runnable Session path', () => {
    const workflowRunId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childRunId = '11111111-1111-4111-8111-111111111111'
    const sourceName = 'parent.jsonl'
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run a workflow' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-workflow', name: 'subagent', arguments: { workflow: true } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-workflow', toolName: 'subagent', content: 'Workflow completed',
        details: {
          mode: 'workflow', runId: workflowRunId, toolCallId: 'call-workflow', results: [],
          workflowChildren: {
            version: 1, parentToolCallId: 'call-workflow', workflowRunId, inventoryComplete: true,
            workflowState: 'completed',
            children: [{ childId: 'inspect-readme', runId: childRunId, agent: 'scout', sessionName: 'inspect-readme', state: 'completed' }],
          },
        },
      }),
      {
        type: 'custom_message', customType: 'subagent-notify', id: 'n1', parentId: 'r1',
        timestamp: '2026-01-01T10:00:03.000Z', content: 'Workflow completed',
        details: {
          runs: [{
            agent: 'workflow', runId: workflowRunId,
            childRuns: [{
              runId: childRunId, agent: 'scout',
              sessionValue: `parent/${childRunId}/run-0/session.jsonl`,
            }],
          }],
        },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source, sourceName))
    const callEvent = view.events.find((event) => event.kind === 'tool-call')

    expect(callEvent?.subagent?.targetFile).toBe(
      `subagent-artifacts/${childRunId}_scout_transcript.jsonl`,
    )
    expect(callEvent?.subagents).toBeUndefined()
  })

  it('does not show a subagent entry for a management call without child Sessions', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Read the workflow guide' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-guide', name: 'subagent', arguments: { action: 'guide', topic: 'workflows' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-guide', toolName: 'subagent', content: 'Guide content',
        details: { mode: 'management', results: [] },
      }),
    )

    const view = buildSessionView(parseSessionJsonl(source))

    expect(view.events.find((event) => event.kind === 'tool-call')?.subagent).toBeUndefined()
    expect(view.events.find((event) => event.kind === 'tool-result')?.subagent).toBeUndefined()
  })

  it('does not link an asynchronous notice when its runId matches multiple results', () => {
    const runId = '7df2a179-13a8-469a-a68a-bad6cbceb09c'
    const childSession = `/home/user/.pi/agent/sessions/--project--/parent/${runId}/run-0/session.jsonl`
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Start workers' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: {} }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent', content: 'Worker launched',
        details: { runId, toolCallId: 'call-1', results: [] },
      }),
      entry('a2', 'r1', '2026-01-01T10:00:03.000Z', {
        role: 'assistant', content: [{ type: 'toolCall', id: 'call-2', name: 'subagent', arguments: {} }],
      }),
      entry('r2', 'a2', '2026-01-01T10:00:04.000Z', {
        role: 'toolResult', toolCallId: 'call-2', toolName: 'subagent', content: 'Worker launched',
        details: { runId, toolCallId: 'call-2', results: [] },
      }),
      {
        type: 'custom_message', customType: 'subagent-notify', id: 'n1', parentId: 'r2',
        timestamp: '2026-01-01T10:00:05.000Z', content: `Worker session: ${childSession}`,
        details: { runs: [{ agent: 'worker', runId, sessionValue: childSession }] },
      },
    )

    const view = buildSessionView(parseSessionJsonl(source))
    const calls = view.events.filter((event) => event.kind === 'tool-call')
    const results = view.events.filter((event) => event.kind === 'tool-result')

    expect(results).toHaveLength(2)
    expect(calls.every((call) => call.subagent === undefined)).toBe(true)
    expect(results.every((result) => result.subagent === undefined)).toBe(true)
  })

  it('does not infer a child Session from a generic sessionId in an ordinary tool result', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Run ordinary work' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'grep', arguments: { pattern: 'session' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'call-1', toolName: 'grep', content: 'Search complete',
        details: { sessionId: 'ordinary-job-42' },
      }),
    )

    const result = buildSessionView(parseSessionJsonl(source)).events.find((event) => event.kind === 'tool-result')

    expect(result?.subagent).toBeUndefined()
  })

  it('does not treat a grep match for a subagent artifact path as a child Session reference', () => {
    const source = jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:00.000Z', { role: 'user', content: 'Search for paths' }),
      entry('a1', 'u1', '2026-01-01T10:00:01.000Z', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'grep-1', name: 'grep', arguments: { pattern: 'session path' } }],
      }),
      entry('r1', 'a1', '2026-01-01T10:00:02.000Z', {
        role: 'toolResult', toolCallId: 'grep-1', toolName: 'grep',
        content: [{ type: 'text', text: 'docs/example.md: subagent-artifacts/not-a-session.jsonl' }],
      }),
    )

    const result = buildSessionView(parseSessionJsonl(source)).events.find((event) => event.kind === 'tool-result')

    expect(result?.subagent).toBeUndefined()
  })

  it('models a context edit that omits its target from model context', () => {
    const userMessage = entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'Draft message' })
    const edit = {
      type: 'context_edit',
      id: 'e1',
      parentId: 'u1',
      timestamp: '2026-01-01T10:00:02.000Z',
      targetId: 'u1',
      replacement: null,
    }
    const view = buildSessionView(parseSessionJsonl(jsonl(header, userMessage, edit)))
    const editEvent = view.events.find((e) => e.kind === 'system' && e.title === 'Context Edit')

    expect(editEvent).toBeDefined()
    expect(editEvent?.content).toContain('omitted from model context')
  })

  it('shows the replacement text of a context edit', () => {
    const userMessage = entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'Draft message' })
    const edit = {
      type: 'context_edit',
      id: 'e1',
      parentId: 'u1',
      timestamp: '2026-01-01T10:00:02.000Z',
      targetId: 'u1',
      replacement: { content: 'Final prompt text' },
    }
    const view = buildSessionView(parseSessionJsonl(jsonl(header, userMessage, edit)))
    const editEvent = view.events.find((e) => e.kind === 'system' && e.title === 'Context Edit')

    expect(editEvent).toBeDefined()
    expect(editEvent?.content).toContain('Final prompt text')
  })

  it('models a usage entry with its kind, model, and tokens', () => {
    const userMessage = entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'Hi' })
    const usage = {
      type: 'usage',
      id: 'us1',
      parentId: 'u1',
      timestamp: '2026-01-01T10:00:02.000Z',
      kind: 'cache_write',
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      usage: { input: 100, output: 200, totalTokens: 300 },
    }
    const view = buildSessionView(parseSessionJsonl(jsonl(header, userMessage, usage)))
    const usageEvent = view.events.find((e) => e.kind === 'system' && e.title === 'Usage: cache_write')

    expect(usageEvent).toBeDefined()
    expect(usageEvent?.content).toContain('Model: anthropic / claude-3-7-sonnet')
    expect(usageEvent?.content).toContain('input=100, output=200, totalTokens=300')
  })
})

describe('buildSessionView: persisted model-context projection', () => {
  const source = jsonl(
    header,
    entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'First prompt' }),
    entry('a1', 'u1', '2026-01-01T10:00:02.000Z', { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] }),
    { type: 'custom', id: 'o1', parentId: 'a1', timestamp: '2026-01-01T10:00:02.100Z', customType: 'pi-session-viewer.observation', data: {
      schemaVersion: 2, piVersion: '1.7.0', anchorEntryId: 'u1', assistantEntryId: 'a1',
      system: { kind: 'value', value: [{ role: 'system', text: 'Observed prompt' }] },
      tools: { kind: 'value', value: [] },
    } },
    entry('u2', 'o1', '2026-01-01T10:00:03.000Z', { role: 'user', content: 'Second prompt' }),
  )

  it('marks the events a projection excludes and leaves the rest alone', () => {
    const parsed = parseSessionJsonl(source)
    const projection: ContextProjection = {
      leafId: 'u2',
      messageCount: 1,
      contextEntryCount: 1,
      excluded: {
        u1: { state: 'omitted' },
        a1: { state: 'not-in-context' },
      },
    }
    const view = buildSessionView(parsed, 'u2', projection)

    const u1 = view.events.find((e) => e.entryId === 'u1' && e.kind === 'user')
    const a1 = view.events.find((e) => e.entryId === 'a1' && e.kind === 'assistant')
    const requestState = view.events.filter((e) => e.entryId === 'a1'
      && (e.kind === 'system-prompt' || e.kind === 'tool-definitions'))
    const u2 = view.events.find((e) => e.entryId === 'u2' && e.kind === 'user')

    expect(u1?.contextExclusion).toEqual({ state: 'omitted' })
    expect(a1?.contextExclusion).toEqual({ state: 'not-in-context' })
    expect(requestState).toHaveLength(2)
    expect(requestState.every((event) => event.contextExclusion === undefined)).toBe(true)
    expect(u2?.contextExclusion).toBeUndefined()
  })

  it('counts excluded events per turn', () => {
    const parsed = parseSessionJsonl(source)
    const projection: ContextProjection = {
      leafId: 'u2',
      messageCount: 1,
      contextEntryCount: 1,
      excluded: {
        u1: { state: 'omitted' },
        a1: { state: 'omitted' },
      },
    }
    const turns = buildSessionView(parsed, 'u2', projection).turns

    const [setupTurn, excludedTurn, finalTurn] = turns
    assert.ok(setupTurn, 'expected a setup turn')
    assert.ok(excludedTurn, 'expected the turn with excluded entries')
    assert.ok(finalTurn, 'expected the final turn')
    expect(setupTurn.id).toBe('turn-setup')
    expect(setupTurn.contextExcludedCount).toBeUndefined()
    expect(excludedTurn.contextExcludedCount).toBe(2)
    expect(finalTurn.contextExcludedCount).toBeUndefined()
  })

  it('marks nothing when no projection was provided', () => {
    const parsed = parseSessionJsonl(source)
    const view = buildSessionView(parsed, 'u2')

    expect(view.events.every((e) => !e.contextExclusion)).toBe(true)
    expect(view.turns.every((t) => !t.contextExcludedCount)).toBe(true)
  })

  it('不会把原型链同名 entry id 误判为上下文排除项', () => {
    const parsed = parseSessionJsonl(jsonl(
      header,
      entry('constructor', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'Prototype-safe entry' }),
    ))
    const view = buildSessionView(parsed, 'constructor', {
      leafId: 'constructor',
      messageCount: 1,
      contextEntryCount: 1,
      excluded: {},
    })

    expect(view.events.find((event) => event.entryId === 'constructor')?.contextExclusion).toBeUndefined()
  })
})

describe('buildSessionView: the two ends of a context edit', () => {
  const baseSession = jsonl(
    header,
    entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'Original prompt' }),
    entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'false' } },
      ],
    }),
    entry('r1', 'a1', '2026-01-01T10:00:03.000Z', {
      role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: true, content: 'failed',
    }),
  )

  const withEdit = jsonl(
    baseSession,
    {
      type: 'context_edit',
      id: 'e1',
      parentId: 'r1',
      timestamp: '2026-01-01T10:00:04.000Z',
      targetId: 'a1',
      replacement: null,
    },
  )

  it('links the edit to its single target', () => {
    const parsed = parseSessionJsonl(withEdit)
    const projection: ContextProjection = {
      leafId: 'e1',
      messageCount: 1,
      contextEntryCount: 1,
      excluded: {
        a1: { state: 'omitted', editId: 'e1' },
      },
    }
    const view = buildSessionView(parsed, 'e1', projection)
    const editEvent = view.events.find((e) => e.entryId === 'e1')

    expect(editEvent?.contextEdit).toEqual({
      targetEntryId: 'a1',
      targetOnBranch: true,
    })
    expect(editEvent?.content).toContain('Target: a1')
    expect(editEvent?.content).toContain('Call bash')
    expect(editEvent?.content).toContain('omitted from model context')
  })

  it('reports a target that is not on the shown branch instead of guessing', () => {
    const offBranch = jsonl(
      baseSession,
      {
        type: 'context_edit',
        id: 'e1',
        parentId: 'r1',
        timestamp: '2026-01-01T10:00:04.000Z',
        targetId: 'nonexistent-entry',
        replacement: null,
      },
    )
    const parsed = parseSessionJsonl(offBranch)
    const projection: ContextProjection = {
      leafId: 'e1',
      messageCount: 1,
      contextEntryCount: 1,
      excluded: {},
    }
    const view = buildSessionView(parsed, 'e1', projection)
    const editEvent = view.events.find((e) => e.entryId === 'e1')

    expect(editEvent?.contextEdit).toEqual({
      targetEntryId: 'nonexistent-entry',
      targetOnBranch: false,
    })
    expect(editEvent?.content).toContain('(not on this branch)')
  })

  it('resolves the replacement text of a replacing edit', () => {
    const replaced = jsonl(
      baseSession,
      {
        type: 'context_edit',
        id: 'e2',
        parentId: 'r1',
        timestamp: '2026-01-01T10:00:04.000Z',
        targetId: 'a1',
        replacement: { content: 'Alternative answer' },
      },
    )
    const parsed = parseSessionJsonl(replaced)
    const view = buildSessionView(parsed, 'e2', { leafId: 'e2', messageCount: 2, contextEntryCount: 3, excluded: {} })
    const editEvent = view.events.find((e) => e.entryId === 'e2')

    expect(editEvent?.content).toContain('model context replaced with:\n\nAlternative answer')
  })

  it('adds no link when no projection was provided', () => {
    const parsed = parseSessionJsonl(withEdit)
    const view = buildSessionView(parsed, 'e1')
    const editEvent = view.events.find((e) => e.entryId === 'e1')

    expect(editEvent?.contextEdit).toBeUndefined()
  })
})

describe('primaryEventForEntry', () => {
  it('selects assistant before thinking or tool-call', () => {
    const view = buildSessionView(parseSessionJsonl(jsonl(
      header,
      entry('u1', null, '2026-01-01T10:00:01.000Z', { role: 'user', content: 'test' }),
      entry('a1', 'u1', '2026-01-01T10:00:02.000Z', {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'think' },
          { type: 'text', text: 'reply' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
        ],
      }),
    )))
    const a1Events = view.events.filter((e) => e.entryId === 'a1')
    const primary = primaryEventForEntry(a1Events)
    expect(primary?.kind).toBe('assistant')
  })
})

describe('buildSessionView: unknown event metadata', () => {
  it('原型链同名的未知事件类型仍按未知事件展示', () => {
    const parsed = parseSessionJsonl(jsonl(
      header,
      {
        type: 'constructor',
        id: 'unknown-1',
        parentId: null,
        timestamp: '2026-01-01T10:00:01.000Z',
        data: { note: 'unknown' },
      },
    ))

    expect(buildSessionView(parsed).events.find((event) => event.entryId === 'unknown-1')?.title)
      .toBe('Unknown event: constructor')
  })
})
