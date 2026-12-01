import assert from 'node:assert/strict'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolvePiVersion } from '../host/pi-runtime'
import registerObservation from './observation'

vi.mock('../host/pi-runtime', () => ({
  resolvePiVersion: vi.fn(),
}))

const requestTool = {
  type: 'function',
  name: 'request_read',
  description: 'request observed tool',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
}

function createHarness(sourceInfo: Record<string, unknown> = {
  path: '/extensions/request-read.ts',
  source: 'local',
}) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
  const appended: Array<{ type: string; data: Record<string, unknown> }> = []
  const branch = [
    {
      type: 'message',
      id: 'user-entry',
      parentId: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'hello' },
    },
    {
      type: 'message',
      id: 'assistant-entry',
      parentId: 'user-entry',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'assistant', content: [], stopReason: 'stop' },
    },
  ]
  const sessionManager = {
    getLeafId: () => 'user-entry',
    getSessionId: () => 'session-id',
    getBranch: () => branch,
  }
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
    getAllTools: () => [{
      name: 'request_read',
      sourceInfo,
    }],
    appendEntry: (type: string, data: Record<string, unknown>) => appended.push({ type, data }),
  }
  registerObservation(pi as never)

  const observeAndComplete = () => {
    const assistantEntry = branch[1]
    assert.ok(assistantEntry, 'expected the assistant entry in the observation fixture')
    handlers.get('before_provider_request')?.({
      payload: {
        model: 'test',
        instructions: 'request-observed system',
        input: [{ role: 'user', content: 'hello' }],
        tools: [requestTool],
      },
    }, { sessionManager })
    handlers.get('turn_end')?.({
      outcome: 'completed',
      messageEntryId: 'assistant-entry',
      message: assistantEntry.message,
    }, { sessionManager })
  }

  return { appended, observeAndComplete }
}

describe('request observation lifecycle', () => {
  beforeEach(() => {
    vi.mocked(resolvePiVersion).mockReset()
  })

  it('Pi 版本未知时仍保存已完成请求的真实 observation', () => {
    vi.mocked(resolvePiVersion).mockReturnValue(undefined)
    const { appended, observeAndComplete } = createHarness()

    observeAndComplete()

    expect(appended).toHaveLength(1)
    expect(appended[0]).toEqual({
      type: 'pi-session-viewer.observation',
      data: {
        schemaVersion: 2,
        anchorEntryId: 'user-entry',
        assistantEntryId: 'assistant-entry',
        system: {
          kind: 'value',
          value: [{ role: 'system', text: 'request-observed system' }],
        },
        tools: {
          kind: 'value',
          value: [{
            name: 'request_read',
            description: 'request observed tool',
            parameters: requestTool.parameters,
            request: requestTool,
          }],
        },
        toolSources: [{
          name: 'request_read',
          sourceInfo: { path: '/extensions/request-read.ts', source: 'local' },
        }],
      },
    })
  })

  it('Pi 版本可探测时继续保留诊断版本元数据', () => {
    vi.mocked(resolvePiVersion).mockReturnValue('1.7.0')
    const { appended, observeAndComplete } = createHarness()

    observeAndComplete()

    expect(appended).toHaveLength(1)
    expect(appended[0]?.data.piVersion).toBe('1.7.0')
  })

  it('只持久化可被当前 reader 接受的非空白工具来源字段', () => {
    vi.mocked(resolvePiVersion).mockReturnValue('1.7.0')
    const { appended, observeAndComplete } = createHarness({
      path: '   ',
      source: 'local',
      scope: '',
      origin: 'extension',
    })

    observeAndComplete()

    expect(appended[0]?.data.toolSources).toEqual([{
      name: 'request_read',
      sourceInfo: { source: 'local', origin: 'extension' },
    }])
  })
})
