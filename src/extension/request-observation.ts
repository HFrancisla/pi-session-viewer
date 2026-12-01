import type {
  ObservedSystemInstruction,
  ObservedToolDeclaration,
  RawObject,
} from '../core/types'
import { isObject } from '../core/value'

export interface ExtractedRequestState {
  systemInstructions?: ObservedSystemInstruction[]
  tools?: ObservedToolDeclaration[]
}

function copyObject(value: RawObject): RawObject | undefined {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return
    const copy = JSON.parse(serialized) as unknown
    return isObject(copy) ? copy : undefined
  } catch {
    return
  }
}

function instructionTexts(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return
  const texts: string[] = []
  for (const block of value) {
    if (typeof block === 'string') {
      texts.push(block)
      continue
    }
    if (!isObject(block)) return
    if (typeof block.text === 'string'
      && (block.type === undefined || block.type === 'text' || block.type === 'input_text')) {
      texts.push(block.text)
      continue
    }
    // 无文本内容块（例如缓存标记）不贡献系统指令；未知的含文本结构
    // 不能静默重解释。
    if (block.text === undefined) continue
    return
  }
  return texts
}

function normalizeTool(value: unknown): ObservedToolDeclaration | undefined {
  if (!isObject(value)) return
  if (value.name === '__pi_deferred_placeholder__' && value.defer_loading === true) return
  const request = copyObject(value)
  if (!request) return

  if (request.type === 'function' && isObject(request.function) && typeof request.function.name === 'string') {
    return {
      name: request.function.name,
      ...(typeof request.function.description === 'string' ? { description: request.function.description } : {}),
      ...(request.function.parameters !== undefined ? { parameters: request.function.parameters } : {}),
      request,
    }
  }

  if (request.type === 'custom' && isObject(request.custom) && typeof request.custom.name === 'string') {
    return {
      name: request.custom.name,
      ...(typeof request.custom.description === 'string' ? { description: request.custom.description } : {}),
      request,
    }
  }

  if (isObject(request.toolSpec) && typeof request.toolSpec.name === 'string') {
    const inputSchema = isObject(request.toolSpec.inputSchema) ? request.toolSpec.inputSchema.json : undefined
    return {
      name: request.toolSpec.name,
      ...(typeof request.toolSpec.description === 'string' ? { description: request.toolSpec.description } : {}),
      ...(inputSchema !== undefined ? { parameters: inputSchema } : {}),
      request,
    }
  }

  if (typeof request.name !== 'string') return
  return {
    name: request.name,
    ...(typeof request.description === 'string' ? { description: request.description } : {}),
    ...(request.parameters !== undefined
      ? { parameters: request.parameters }
      : request.parametersJsonSchema !== undefined ? { parameters: request.parametersJsonSchema }
      : request.input_schema !== undefined ? { parameters: request.input_schema } : {}),
    request,
  }
}

function upsertTool(tools: ObservedToolDeclaration[], tool: ObservedToolDeclaration): void {
  const existing = tools.findIndex(candidate => candidate.name === tool.name)
  if (existing >= 0) tools[existing] = tool
  else tools.push(tool)
}

function applyToolList(tools: ObservedToolDeclaration[], value: unknown): boolean {
  if (!Array.isArray(value)) return false
  const names = new Set<string>()
  for (const raw of value) {
    const tool = normalizeTool(raw)
    if (!tool) {
      if (isObject(raw) && raw.name === '__pi_deferred_placeholder__' && raw.defer_loading === true) continue
      return false
    }
    if (names.has(tool.name)) return false
    names.add(tool.name)
    upsertTool(tools, tool)
  }
  return true
}

function removeTool(tools: ObservedToolDeclaration[], name: unknown): boolean {
  if (typeof name !== 'string') return false
  const index = tools.findIndex(tool => tool.name === name)
  if (index >= 0) tools.splice(index, 1)
  return true
}

const RESPONSES_TOOL_REMOVAL_PREFIX = 'The following tools are no longer available. Do not call them:\n'

function applyResponsesToolRemovalInstructions(
  tools: ObservedToolDeclaration[],
  content: unknown,
): boolean {
  const texts = instructionTexts(content)
  if (!texts) return true
  for (const text of texts) {
    const direct = text.startsWith(RESPONSES_TOOL_REMOVAL_PREFIX) ? 0 : -1
    const separated = text.lastIndexOf('\n\n' + RESPONSES_TOOL_REMOVAL_PREFIX)
    const start = direct >= 0 ? direct : separated >= 0 ? separated + 2 : -1
    if (start < 0) continue
    const lines = text.slice(start + RESPONSES_TOOL_REMOVAL_PREFIX.length).split('\n')
      .filter(line => line.length > 0)
    if (lines.length === 0 || lines.some(line => !line.startsWith('- ') || line.length <= 2)) return false
    for (const line of lines) {
      if (!removeTool(tools, line.slice(2))) return false
    }
  }
  return true
}

function applyToolBlocks(tools: ObservedToolDeclaration[], content: unknown): boolean {
  if (!Array.isArray(content)) return true
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'tool_addition') {
      const tool = isObject(block.tool) && block.tool.type === 'tool_definition'
        ? normalizeTool(block.tool.definition)
        : undefined
      if (!tool) return false
      upsertTool(tools, tool)
    } else if (block.type === 'tool_removal') {
      if (!isObject(block.tool) || !removeTool(tools, block.tool.name)) return false
    }
  }
  return true
}

function appendInstructions(
  target: ObservedSystemInstruction[],
  role: 'system' | 'developer',
  content: unknown,
): boolean {
  const texts = instructionTexts(content)
  if (!texts) return false
  for (const text of texts) target.push({ role, text })
  return true
}

function extractGoogleRequestState(payload: RawObject): ExtractedRequestState {
  if (!Array.isArray(payload.contents) || !isObject(payload.config)) return {}
  const config = payload.config
  const instructions: ObservedSystemInstruction[] = []
  let systemKnown = true
  if (config.systemInstruction !== undefined) {
    if (typeof config.systemInstruction === 'string') {
      instructions.push({ role: 'system', text: config.systemInstruction })
    } else {
      systemKnown = false
    }
  }

  const tools: ObservedToolDeclaration[] = []
  let toolsKnown = true
  if (config.tools !== undefined) {
    if (!Array.isArray(config.tools)) {
      toolsKnown = false
    } else {
      const seen = new Set<string>()
      for (const group of config.tools) {
        if (!isObject(group) || !Array.isArray(group.functionDeclarations)) {
          toolsKnown = false
          break
        }
        for (const raw of group.functionDeclarations) {
          const tool = normalizeTool(raw)
          if (!tool || seen.has(tool.name)) {
            toolsKnown = false
            break
          }
          seen.add(tool.name)
          tools.push(tool)
        }
        if (!toolsKnown) break
      }
    }
  }

  return {
    ...(systemKnown ? { systemInstructions: instructions } : {}),
    ...(toolsKnown ? { tools } : {}),
  }
}

function extractBedrockRequestState(payload: RawObject): ExtractedRequestState {
  if (!Array.isArray(payload.messages)) return {}
  const instructions: ObservedSystemInstruction[] = []
  const systemKnown = payload.system === undefined
    ? true
    : appendInstructions(instructions, 'system', payload.system)

  const tools: ObservedToolDeclaration[] = []
  let toolsKnown = true
  if (payload.toolConfig !== undefined) {
    if (!isObject(payload.toolConfig) || !Array.isArray(payload.toolConfig.tools)) {
      toolsKnown = false
    } else {
      const names = new Set<string>()
      for (const raw of payload.toolConfig.tools) {
        const tool = normalizeTool(raw)
        if (!tool || names.has(tool.name)) {
          toolsKnown = false
          break
        }
        names.add(tool.name)
        tools.push(tool)
      }
    }
  }

  return {
    ...(systemKnown ? { systemInstructions: instructions } : {}),
    ...(toolsKnown ? { tools } : {}),
  }
}

function extractPiMessagesRequestState(payload: RawObject): ExtractedRequestState {
  if (!isObject(payload.context) || !Array.isArray(payload.context.messages)) return {}
  const instructions: ObservedSystemInstruction[] = []
  const tools: ObservedToolDeclaration[] = []
  let systemKnown = true
  let toolsKnown = true

  for (const item of payload.context.messages) {
    if (!isObject(item)) {
      systemKnown = false
      toolsKnown = false
      continue
    }
    if (systemKnown && item.role === 'system' && item.content !== undefined) {
      systemKnown = appendInstructions(instructions, 'system', item.content)
    }
    if (toolsKnown && item.toolsAdded !== undefined) {
      toolsKnown = applyToolList(tools, item.toolsAdded)
    }
    if (toolsKnown && item.toolsRemoved !== undefined) {
      if (!Array.isArray(item.toolsRemoved)) {
        toolsKnown = false
      } else {
        for (const reference of item.toolsRemoved) {
          if (!isObject(reference) || !removeTool(tools, reference.name)) {
            toolsKnown = false
            break
          }
        }
      }
    }
  }

  return {
    ...(systemKnown ? { systemInstructions: instructions } : {}),
    ...(toolsKnown ? { tools } : {}),
  }
}

/**
 * 只提取 Viewer 能在 before_provider_request 边界无损映射的请求事实。
 * undefined 表示未知；空数组表示明确观测到的空状态。
 */
export function extractRequestState(payload: unknown, api?: string): ExtractedRequestState {
  if (!isObject(payload)) return {}
  if (api === 'google-generative-ai' || api === 'google-vertex') return extractGoogleRequestState(payload)
  if (api === 'bedrock-converse-stream') return extractBedrockRequestState(payload)
  if (api === 'pi-messages') return extractPiMessagesRequestState(payload)
  const input = Array.isArray(payload.input) ? payload.input : undefined
  const messages = Array.isArray(payload.messages) ? payload.messages : undefined
  if (!input && !messages) return {}
  const isResponses = input !== undefined
  const isThreadContinue = isObject(payload.thread) && payload.thread.type === 'continue'

  const instructions: ObservedSystemInstruction[] = []
  // Anthropic 线程续传通常省略固定的 system/tools 前缀；缺失字段未知，
  // 但若钩子实际看到显式字段，仍按字段保留该观测。
  let systemKnown = !isThreadContinue
    || payload.instructions !== undefined
    || payload.system !== undefined
  if (payload.instructions !== undefined) {
    systemKnown = appendInstructions(instructions, 'system', payload.instructions)
  }
  if (systemKnown && payload.system !== undefined) {
    systemKnown = appendInstructions(instructions, 'system', payload.system)
  }

  const tools: ObservedToolDeclaration[] = []
  let toolsKnown = isThreadContinue
    ? payload.tools !== undefined && applyToolList(tools, payload.tools)
    : payload.tools === undefined || applyToolList(tools, payload.tools)

  const sequence = input ?? messages ?? []
  for (const item of sequence) {
    if (!isObject(item)) {
      systemKnown = false
      toolsKnown = false
      continue
    }
    const role = item.role === 'system' || item.role === 'developer' ? item.role : undefined
    if (systemKnown && role && item.content !== undefined) {
      systemKnown = appendInstructions(instructions, role, item.content)
    }
    if (toolsKnown && isResponses && role && item.content !== undefined) {
      toolsKnown = applyResponsesToolRemovalInstructions(tools, item.content)
    }

    if (toolsKnown && item.tools !== undefined) {
      toolsKnown = applyToolList(tools, item.tools)
    }
    if (toolsKnown && (item.type === 'additional_tools' || item.type === 'tool_search_output')) {
      toolsKnown = applyToolList(tools, item.tools)
    }
    if (toolsKnown && item.type === 'tool_removal') {
      toolsKnown = isObject(item.tool) && removeTool(tools, item.tool.name)
    }
    if (toolsKnown && item.content !== undefined) {
      toolsKnown = applyToolBlocks(tools, item.content)
    }
  }

  return {
    ...(systemKnown ? { systemInstructions: instructions } : {}),
    ...(toolsKnown ? { tools } : {}),
  }
}
