import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'
import type { Model } from '@earendil-works/pi-ai'
import { streamSimple as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages'
import { streamSimple as streamGoogle } from '@earendil-works/pi-ai/api/google-generative-ai'
import { streamSimple as streamMistral } from '@earendil-works/pi-ai/api/mistral-conversations'
import { streamSimple as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as streamResponses } from '@earendil-works/pi-ai/api/openai-responses'
import { streamSimple as streamPiMessages } from '@earendil-works/pi-ai/api/pi-messages'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { extractRequestState } from './request-observation'

describe('extractRequestState', () => {
  it('提取 OpenAI Completions 的系统/开发者指令和顶层及中途工具声明', () => {
    const read = {
      type: 'function',
      function: {
        name: 'read',
        description: 'read files',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        strict: false,
      },
    }
    const write = {
      type: 'function',
      function: {
        name: 'write',
        description: 'write files',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        strict: false,
      },
    }
    const result = extractRequestState({
      model: 'test',
      messages: [
        { role: 'system', content: 'base' },
        { role: 'user', content: 'hello' },
        { role: 'developer', content: [{ type: 'text', text: 'later rule' }] },
        { role: 'system', tools: [write] },
      ],
      tools: [read],
    })

    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'base' },
      { role: 'developer', text: 'later rule' },
    ])
    expect(result.tools?.map(tool => tool.name)).toEqual(['read', 'write'])
    expect(result.tools?.[0]).toMatchObject({
      name: 'read',
      description: 'read files',
      parameters: read.function.parameters,
      request: read,
    })
  })

  it('提取 OpenAI Responses 的独立 instructions、input 指令与 additional_tools 重声明', () => {
    const initial = {
      type: 'function',
      name: 'read',
      description: 'old',
      parameters: { type: 'object', properties: {} },
      strict: false,
    }
    const replacement = {
      type: 'function',
      name: 'read',
      description: 'new',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      strict: false,
    }
    const extra = {
      type: 'function',
      name: 'grep',
      description: 'grep',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } } },
      strict: false,
    }
    const write = {
      type: 'function',
      name: 'write',
      description: 'write',
      parameters: { type: 'object', properties: {} },
      strict: false,
    }
    const result = extractRequestState({
      model: 'test',
      instructions: 'top level',
      input: [
        { role: 'developer', content: 'mid update' },
        { type: 'additional_tools', role: 'developer', tools: [replacement, extra] },
        { role: 'user', content: [{ type: 'input_text', text: 'ordinary user text' }] },
      ],
      tools: [initial, write],
    })

    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'top level' },
      { role: 'developer', text: 'mid update' },
    ])
    expect(result.tools?.map(tool => [tool.name, tool.description])).toEqual([
      ['read', 'new'],
      ['write', 'write'],
      ['grep', 'grep'],
    ])
  })

  it('提取 Anthropic Messages 的 system 内容块以及中途工具新增、重声明和删除', () => {
    const result = extractRequestState({
      model: 'test',
      system: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
      messages: [
        { role: 'user', content: 'hello' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'later' },
            {
              type: 'tool_removal',
              tool: { type: 'tool_reference', name: 'write' },
            },
            {
              type: 'tool_addition',
              tool: {
                type: 'tool_definition',
                definition: {
                  name: 'read',
                  description: 'new read',
                  input_schema: { type: 'object', properties: { path: { type: 'string' } } },
                },
              },
            },
          ],
        },
      ],
      tools: [
        {
          name: 'read',
          description: 'old read',
          input_schema: { type: 'object', properties: {} },
        },
        {
          name: 'write',
          description: 'write',
          input_schema: { type: 'object', properties: {} },
        },
        {
          name: '__pi_deferred_placeholder__',
          description: 'Reserved placeholder. Never available. Never call this.',
          input_schema: { type: 'object', properties: {}, required: [] },
          defer_loading: true,
        },
      ],
    })

    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'first' },
      { role: 'system', text: 'second' },
      { role: 'system', text: 'later' },
    ])
    expect(result.tools?.map(tool => [tool.name, tool.description])).toEqual([
      ['read', 'new read'],
    ])
    const readTool = result.tools?.[0]
    assert.ok(readTool, 'expected the redeclared read tool')
    expect(readTool.parameters).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
    })
  })

  it('按 OpenAI Responses 的增量语义应用工具移除和后续重声明', () => {
    const read = {
      type: 'function',
      name: 'read',
      description: 'read',
      parameters: { type: 'object', properties: {} },
      strict: false,
    }
    const write = {
      type: 'function',
      name: 'write',
      description: 'write',
      parameters: { type: 'object', properties: {} },
      strict: false,
    }
    const replacement = {
      ...read,
      description: 'read again',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    }

    const removed = extractRequestState({
      model: 'test',
      input: [
        { type: 'additional_tools', role: 'developer', tools: [read, write] },
        {
          role: 'developer',
          content: 'The following tools are no longer available. Do not call them:\n- read',
        },
      ],
    })
    expect(removed.tools?.map(tool => tool.name)).toEqual(['write'])

    const readded = extractRequestState({
      model: 'test',
      input: [
        { type: 'additional_tools', role: 'developer', tools: [read, write] },
        {
          role: 'developer',
          content: 'The following tools are no longer available. Do not call them:\n- read',
        },
        {
          role: 'developer',
          content: 'This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable.',
        },
        { type: 'additional_tools', role: 'developer', tools: [replacement] },
      ],
    })
    expect(readded.tools?.map(tool => [tool.name, tool.description])).toEqual([
      ['write', 'write'],
      ['read', 'read again'],
    ])

    const completions = extractRequestState({
      model: 'test',
      messages: [{
        role: 'developer',
        content: 'The following tools are no longer available. Do not call them:\n- read',
      }],
      tools: [{
        type: 'function',
        function: {
          name: 'read',
          description: 'read',
          parameters: { type: 'object', properties: {} },
        },
      }],
    })
    expect(completions.tools?.map(tool => tool.name)).toEqual(['read'])
  })

  it('不可序列化的工具声明只让工具字段降级为未知', () => {
    const tool: Record<string, unknown> = {
      type: 'function',
      name: 'read',
      description: 'read',
      parameters: { type: 'object', properties: {} },
    }
    tool.self = tool

    const result = extractRequestState({
      model: 'test',
      instructions: 'known prompt',
      input: [],
      tools: [tool],
    })

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'known prompt' }])
    expect(result.tools).toBeUndefined()
  })

  it('单个工具声明批次内同名冲突不被折叠为已知状态', () => {
    const result = extractRequestState({
      model: 'test',
      messages: [{ role: 'system', content: 'known prompt' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read',
            description: 'first',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'read',
            description: 'conflicting',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
    })

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'known prompt' }])
    expect(result.tools).toBeUndefined()
  })

  it('Anthropic thread continue 缺少 system/tools 时保持未知，而不是明确空值', () => {
    const result = extractRequestState({
      model: 'test',
      messages: [{ role: 'user', content: 'new suffix' }],
      thread: { type: 'continue', previous_message_id: 'msg_1' },
    })

    expect(result.systemInstructions).toBeUndefined()
    expect(result.tools).toBeUndefined()
  })

  it('thread continue 显式携带的字段仍按字段独立观测', () => {
    const result = extractRequestState({
      model: 'test',
      system: [{ type: 'text', text: 'explicit system' }],
      messages: [{ role: 'user', content: 'new suffix' }],
      thread: { type: 'continue', previous_message_id: 'msg_1' },
    })

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'explicit system' }])
    expect(result.tools).toBeUndefined()
  })

  it('无法识别的请求结构按字段保持未知', () => {
    expect(extractRequestState({ model: 'test', prompt: 'unsupported completion payload' })).toEqual({})
  })

  it('消息序列含不可解析项时不把字段误判为明确空值', () => {
    expect(extractRequestState({
      model: 'test',
      messages: ['corrupted-message'],
      tools: [],
    })).toEqual({})
  })

  it.each(['google-generative-ai', 'google-vertex'])('提取 %s 的 config 系统指令和 functionDeclarations', (api) => {
    const result = extractRequestState({
      model: 'test',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      config: {
        systemInstruction: 'base',
        tools: [{
          functionDeclarations: [{
            name: 'read',
            description: 'read files',
            parametersJsonSchema: { type: 'object', properties: { path: { type: 'string' } } },
          }],
        }],
      },
    }, api)

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'base' }])
    expect(result.tools).toEqual([expect.objectContaining({
      name: 'read',
      description: 'read files',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    })])
  })

  it('提取 Bedrock Converse 的 system 和 toolConfig', () => {
    const result = extractRequestState({
      modelId: 'test',
      messages: [{ role: 'user', content: [{ text: 'hello' }] }],
      system: [{ text: 'base' }],
      toolConfig: {
        tools: [{
          toolSpec: {
            name: 'read',
            description: 'read files',
            inputSchema: { json: { type: 'object', properties: { path: { type: 'string' } } } },
          },
        }],
      },
    }, 'bedrock-converse-stream')

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'base' }])
    expect(result.tools).toEqual([expect.objectContaining({
      name: 'read',
      description: 'read files',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    })])
  })

  it('提取 pi-messages 规范化 context 中的系统指令和工具增删', () => {
    const result = extractRequestState({
      model: 'test',
      context: {
        messages: [
          {
            role: 'system',
            content: 'base',
            toolsAdded: [
              { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } },
              { name: 'write', description: 'write', parameters: { type: 'object', properties: {} } },
            ],
          },
          {
            role: 'system',
            content: 'later',
            toolsRemoved: [{ name: 'write' }],
            toolsAdded: [{ name: 'search', description: 'search', parameters: { type: 'object', properties: {} } }],
          },
        ],
      },
      options: {},
    }, 'pi-messages')

    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'base' },
      { role: 'system', text: 'later' },
    ])
    expect(result.tools?.map(item => item.name)).toEqual(['read', 'search'])
  })

  it.each(['azure-openai-responses', 'openai-codex-responses'])('%s 复用 Responses 请求事实结构', (api) => {
    const result = extractRequestState({
      model: 'test',
      instructions: 'base',
      input: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
    }, api)

    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'base' }])
    expect(result.tools?.map(item => item.name)).toEqual(['read'])
  })
})

describe('extractRequestState 与 Pi 当前 Provider 序列化器', () => {
  const tool = (name: string, description = name) => ({
    name,
    description,
    parameters: { type: 'object', properties: {} },
  })

  it('读取 Pi OpenAI Completions 实际生成的系统指令和中途工具声明', async () => {
    const model: Model<'openai-completions'> = {
      id: 'test',
      name: 'test',
      api: 'openai-completions',
      provider: 'viewer-test',
      baseUrl: 'http://127.0.0.1:1/v1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
      compat: {
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolAdditions: true,
        supportsStrictMode: true,
      },
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read')],
      messages: [
        { role: 'user', content: 'hello', timestamp: 1 },
        {
          role: 'system',
          content: 'later',
          toolsAdded: [tool('search')],
          timestamp: 2,
        },
        { role: 'user', content: 'next', timestamp: 3 },
      ],
    })
    let payload: unknown
    const stream = streamCompletions(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
      fetch: async () => {
        throw new Error('capture-only request')
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload)
    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'base' },
      { role: 'system', text: 'later' },
    ])
    expect(result.tools?.map(item => item.name)).toEqual(['read', 'search'])
  })

  it('读取 Pi OpenAI Responses 实际生成的增量系统指令和工具变更', async () => {
    const model: Model<'openai-responses'> = {
      id: 'test',
      name: 'test',
      api: 'openai-responses',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
      compat: {
        supportsAdditionalTools: true,
        supportsMidConvoSystemMessages: true,
        supportsStrictMode: true,
      },
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read'), tool('write')],
      messages: [
        { role: 'user', content: 'hello', timestamp: 1 },
        {
          role: 'system',
          content: 'later',
          toolsRemoved: [{ name: 'read' }],
          toolsAdded: [tool('search')],
          timestamp: 2,
        },
        { role: 'user', content: 'next', timestamp: 3 },
      ],
    })
    let payload: unknown
    const stream = streamResponses(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
      fetch: async () => {
        throw new Error('capture-only request')
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload)
    expect(result.systemInstructions?.map(instruction => instruction.text)).toEqual([
      'base',
      'This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.',
      'later\n\nThe following tools are no longer available. Do not call them:\n- read',
    ])
    expect(result.tools?.map(item => item.name)).toEqual(['write', 'search'])
  })

  it('读取 Pi Anthropic Messages 实际生成的中途系统与工具增删/重声明', async () => {
    const model: Model<'anthropic-messages'> = {
      id: 'test',
      name: 'test',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'http://127.0.0.1:1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
      compat: {
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: true,
      },
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read'), tool('write')],
      messages: [
        { role: 'user', content: 'hello', timestamp: 1 },
        {
          role: 'system',
          content: 'later',
          toolsRemoved: [{ name: 'write' }],
          toolsAdded: [tool('read', 'new read')],
          timestamp: 2,
        },
        { role: 'user', content: 'next', timestamp: 3 },
      ],
    })
    let payload: unknown
    const stream = streamAnthropic(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
      fetch: async () => {
        throw new Error('capture-only request')
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload)
    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'base' },
      { role: 'system', text: 'later' },
    ])
    expect(result.tools?.map(item => [item.name, item.description])).toEqual([
      ['read', 'new read'],
    ])
  })

  it('读取 Pi Google Generative AI 实际生成的系统和工具声明', async () => {
    const model: Model<'google-generative-ai'> = {
      id: 'gemini-2.5-pro',
      name: 'test',
      api: 'google-generative-ai',
      provider: 'google',
      baseUrl: 'http://127.0.0.1:1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read')],
      messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    })
    let payload: unknown
    const stream = streamGoogle(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload, model.api)
    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'base' }])
    expect(result.tools?.map(item => item.name)).toEqual(['read'])
  })

  it('读取 Pi Mistral Conversations 实际生成的系统和工具声明', async () => {
    const model: Model<'mistral-conversations'> = {
      id: 'test',
      name: 'test',
      api: 'mistral-conversations',
      provider: 'mistral',
      baseUrl: 'http://127.0.0.1:1/v1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read')],
      messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    })
    let payload: unknown
    const stream = streamMistral(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
      fetch: async () => {
        throw new Error('capture-only request')
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload, model.api)
    expect(result.systemInstructions).toEqual([{ role: 'system', text: 'base' }])
    expect(result.tools?.map(item => item.name)).toEqual(['read'])
  })

  it('读取 Pi pi-messages 实际生成的规范化系统和工具变更', async () => {
    const model: Model<'pi-messages'> = {
      id: 'test',
      name: 'test',
      api: 'pi-messages',
      provider: 'viewer-test',
      baseUrl: 'http://127.0.0.1:1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 10_000,
      maxTokens: 1_000,
    }
    const context = normalizeContext({
      systemPrompt: 'base',
      tools: [tool('read'), tool('write')],
      messages: [
        { role: 'user', content: 'hello', timestamp: 1 },
        {
          role: 'system',
          content: 'later',
          toolsRemoved: [{ name: 'write' }],
          toolsAdded: [tool('search')],
          timestamp: 2,
        },
        { role: 'user', content: 'next', timestamp: 3 },
      ],
    })
    let payload: unknown
    const stream = streamPiMessages(model, context, {
      apiKey: 'local',
      onPayload: value => {
        payload = value
      },
      fetch: async () => {
        throw new Error('capture-only request')
      },
    })
    for await (const event of stream) {
      if (event.type === 'error') break
    }

    const result = extractRequestState(payload, model.api)
    expect(result.systemInstructions).toEqual([
      { role: 'system', text: 'base' },
      { role: 'system', text: 'later' },
    ])
    expect(result.tools?.map(item => item.name)).toEqual(['read', 'search'])
  })
})
