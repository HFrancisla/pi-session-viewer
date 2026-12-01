import type {
  ContextProjection,
  EffectivePromptSnapshot,
  EffectiveToolSnapshot,
  ParsedEntry,
  ParsedSession,
  RawObject,
  SessionStats,
  SessionView,
  TimelineEvent,
  TimelineTurn,
} from './types'
import { messageContentText, truncate } from './format'
import { extractSubagentReferences, normalizeSessionRelativePath, subagentReferencesAlias, workflowChildTranscriptPath } from './subagent-detector'
import { getPath } from './session-parser'
import { replayBranchState } from './native-state'
import type { Usage } from '@earendil-works/pi-ai'
import { isViewerRecord } from './observation'
import { sanitizeToolForApi } from './tool-provenance'
import { isObject, ownRecordValue, sameJson, stringValue } from './value'

function sameEffectivePrompt(left?: EffectivePromptSnapshot, right?: EffectivePromptSnapshot): boolean {
  return Boolean(left && right && left.text === right.text && sameJson(left.instructions, right.instructions))
}

function sameEffectiveTools(left?: EffectiveToolSnapshot, right?: EffectiveToolSnapshot): boolean {
  if (!left || !right) return false
  return sameJson(left.tools.map(sanitizeToolForApi), right.tools.map(sanitizeToolForApi))
}

function durationValue(value: RawObject): number | undefined {
  return typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) ? value.durationMs : undefined
}

function modelDetails(provider: string | undefined, id: string | undefined): TimelineEvent['model'] {
  if (!provider && !id) return undefined
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(id !== undefined ? { id } : {}),
  }
}

function usageValue(value: unknown): Usage | undefined {
  if (!isObject(value)) return undefined
  const number = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 ? candidate : undefined
  const input = number(value.input)
  const output = number(value.output)
  const cacheRead = number(value.cacheRead)
  const cacheWrite = number(value.cacheWrite)
  const totalTokens = number(value.totalTokens)
  if (input === undefined || output === undefined || cacheRead === undefined
    || cacheWrite === undefined || totalTokens === undefined) return undefined
  const cost = isObject(value.cost) ? value.cost : undefined
  if (!cost) return undefined
  const costInput = number(cost.input)
  const costOutput = number(cost.output)
  const costCacheRead = number(cost.cacheRead)
  const costCacheWrite = number(cost.cacheWrite)
  const costTotal = number(cost.total)
  if (costInput === undefined || costOutput === undefined || costCacheRead === undefined
    || costCacheWrite === undefined || costTotal === undefined) return undefined
  const cacheWrite1h = number(value.cacheWrite1h)
  const reasoning = number(value.reasoning)
  const imageOutput = number(value.imageOutput)
  if ((value.cacheWrite1h !== undefined && cacheWrite1h === undefined)
    || (value.reasoning !== undefined && reasoning === undefined)
    || (value.imageOutput !== undefined && imageOutput === undefined)
    || (cost.totalFromProvider !== undefined && typeof cost.totalFromProvider !== 'boolean')) return undefined
  return {
    input, output, cacheRead, cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    totalTokens,
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costCacheRead,
      cacheWrite: costCacheWrite,
      total: costTotal,
      ...(typeof cost.totalFromProvider === 'boolean' ? { totalFromProvider: cost.totalFromProvider } : {}),
    },
  }
}

function messageEvents(entry: ParsedEntry, sourceName?: string): TimelineEvent[] {
  const message = isObject(entry.raw.message) ? entry.raw.message : {}
  const role = stringValue(message.role) ?? 'unknown'
  const timestamp = entry.timestamp

  if (role === 'user') {
    const content = messageContentText(message.content)
    const durationMs = durationValue(message)
    return [{
      id: `${entry.id}:user`, entryId: entry.id, kind: 'user', title: 'User', summary: truncate(content),
      content, timestamp,
      ...(durationMs !== undefined ? { durationMs } : {}),
      raw: entry.raw,
    }]
  }

  if (role === 'toolResult') {
    const content = messageContentText(message.content)
    const toolName = stringValue(message.toolName) ?? 'Unknown tool'
    const isError = message.isError === true
    const subagents = extractSubagentReferences(toolName, undefined, content, message.details, sourceName)
    const subagent = subagents[0]
    const durationMs = durationValue(message)
    const usage = usageValue(message.usage)
    const toolCallId = stringValue(message.toolCallId)
    return [{
      id: `${entry.id}:result`, entryId: entry.id, kind: 'tool-result',
      title: `${toolName} ${isError ? 'failed' : 'result'}`, summary: truncate(content), content,
      timestamp,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(usage ? { usage } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      toolName,
      isError,
      ...(subagent ? { subagent } : {}),
      ...(subagents.length > 1 ? { subagents } : {}),
      raw: entry.raw,
    }]
  }

  if (role === 'system') return []

  if (role !== 'assistant') {
    const content = messageContentText(message.content)
    return [{
      id: `${entry.id}:message`, entryId: entry.id, kind: 'system', title: `Message: ${role}`,
      summary: truncate(content), content, timestamp, raw: entry.raw,
    }]
  }

  const modelValue = isObject(message.model) ? message.model : undefined
  const provider = stringValue(message.provider) ?? stringValue(modelValue?.provider)
  const modelId = stringValue(message.model) ?? stringValue(message.modelId) ?? stringValue(modelValue?.id)
  const model = modelDetails(provider, modelId)

  const blocks = Array.isArray(message.content) ? message.content : []
  const events: TimelineEvent[] = []
  let textBuffer: string[] = []
  let textStartIndex = 0

  const flushText = () => {
    if (!textBuffer.length) return
    const content = textBuffer.join('\n\n')
    const durationMs = durationValue(message)
    events.push({
      id: `${entry.id}:assistant:${textStartIndex}`, entryId: entry.id, kind: 'assistant', title: 'Pi Response',
      summary: truncate(content), content, timestamp,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(model ? { model } : {}), raw: entry.raw,
    })
    textBuffer = []
  }

  blocks.forEach((block, index) => {
    if (!isObject(block)) return
    if (block.type === 'text') {
      if (!textBuffer.length) textStartIndex = index
      textBuffer.push(stringValue(block.text) ?? '')
      return
    }
    flushText()
    if (block.type === 'thinking') {
      const content = stringValue(block.thinking) ?? ''
      events.push({
        id: `${entry.id}:thinking:${index}`, entryId: entry.id, kind: 'thinking', title: 'Thinking',
        summary: truncate(content), content, timestamp, ...(model ? { model } : {}), raw: entry.raw,
      })
    } else if (block.type === 'toolCall') {
      const toolName = stringValue(block.name) ?? 'Unknown tool'
      const toolCallId = stringValue(block.id)
      const durationMs = durationValue(block)
      const argumentsJson = JSON.stringify(block.arguments ?? {}, null, 2)
      const argumentsError = stringValue(block.argumentsError)
      const content = argumentsError
        ? `${argumentsJson}\n\nArguments error:\n${argumentsError}`
        : argumentsJson
      events.push({
        id: `${entry.id}:tool:${index}`, entryId: entry.id, kind: 'tool-call', title: `Call ${toolName}`,
        summary: truncate(content), content, timestamp,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        toolName,
        ...(model ? { model } : {}), raw: entry.raw,
      })
    } else if (block.type === 'image') {
      events.push({
        id: `${entry.id}:image:${index}`, entryId: entry.id, kind: 'assistant', title: 'Pi Response',
        summary: `[Image ${stringValue(block.mimeType) ?? 'unknown format'}]`, content: '[Image rendering omitted]',
        timestamp, ...(model ? { model } : {}), raw: entry.raw,
      })
    }
  })
  flushText()

  if (!events.length) {
    const durationMs = durationValue(message)
    events.push({
      id: `${entry.id}:assistant`, entryId: entry.id, kind: 'assistant', title: 'Pi Response', summary: 'No text content',
      content: '', timestamp,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(model ? { model } : {}), raw: entry.raw,
    })
  }
  const usage = usageValue(message.usage)
  if (usage) for (const event of events) event.usage = usage
  return events
}

/**
 * Pi's `context_edit` entry is an append-only edit of one earlier entry's
 * contribution to model context: `replacement: null` drops the target from the
 * context, a non-null replacement replaces its content.
 */
function contextEditReplacementText(raw: RawObject): string | undefined {
  if (raw.replacement === null) return
  const content = isObject(raw.replacement) ? raw.replacement.content : undefined
  if (typeof content === 'string') return content
  return messageContentText(content) || JSON.stringify(content, null, 2)
}

function contextEditContent(raw: RawObject): string {
  const targetId = stringValue(raw.targetId) ?? 'unknown target'
  if (raw.replacement === null) {
    return `Target: ${targetId}\nEffect: omitted from model context`
  }
  const replacementText = contextEditReplacementText(raw) ?? ''
  return `Target: ${targetId}\nEffect: model context replaced with:\n\n${replacementText}`
}

/** Pi's `usage` entry records usage that is not attached to an assistant message. */
function usageContent(raw: RawObject): string {
  const lines: string[] = []
  const model = [stringValue(raw.provider), stringValue(raw.model)].filter(Boolean).join(' / ')
  if (model) lines.push(`Model: ${model}`)

  const usage = isObject(raw.usage) ? raw.usage : undefined
  if (usage) {
    const tokens = ['input', 'output', 'reasoning', 'imageOutput', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'totalTokens']
      .map((key) => (typeof usage[key] === 'number' ? `${key}=${usage[key]}` : undefined))
      .filter((value): value is string => Boolean(value))
    if (tokens.length > 0) lines.push(`Tokens: ${tokens.join(', ')}`)
    if (isObject(usage.cost)) lines.push(`Cost: ${JSON.stringify(usage.cost)}`)
  }

  return lines.length > 0 ? lines.join('\n') : JSON.stringify(raw, null, 2)
}

function systemEvents(entry: ParsedEntry): TimelineEvent[] {
  if (isViewerRecord(entry.raw)) return []

  const raw = entry.raw
  const usageKind = entry.type === 'usage' ? stringValue(raw.kind) : undefined
  const labels = new Map<string, string>([
    ['model_change', 'Model Switch'],
    ['thinking_level_change', 'Thinking Level Switch'],
    ['compaction', 'Context Compaction'],
    ['branch_summary', 'Branch Summary'],
    ['context_edit', 'Context Edit'],
    ['usage', usageKind ? `Usage: ${usageKind}` : 'Usage'],
    ['custom', `Custom event: ${stringValue(raw.customType) ?? 'unnamed'}`],
    ['custom_message', `Custom message: ${stringValue(raw.customType) ?? 'unnamed'}`],
    ['label', 'Branch label'],
    ['session_info', 'Session info'],
  ])
  let content = ''
  let model: { provider?: string; id?: string } | undefined
  if (entry.type === 'model_change') {
    content = `${stringValue(raw.provider) ?? 'Unknown provider'} / ${stringValue(raw.modelId) ?? 'Unknown model'}`
    model = modelDetails(stringValue(raw.provider), stringValue(raw.modelId))
  }
  else if (entry.type === 'thinking_level_change') content = stringValue(raw.thinkingLevel) ?? ''
  else if (entry.type === 'compaction' || entry.type === 'branch_summary') content = stringValue(raw.summary) ?? ''
  else if (entry.type === 'custom_message') content = messageContentText(raw.content)
  else if (entry.type === 'session_info') content = stringValue(raw.name) ?? ''
  else if (entry.type === 'label') content = stringValue(raw.label) ?? ''
  else if (entry.type === 'context_edit') content = contextEditContent(raw)
  else if (entry.type === 'usage') {
    content = usageContent(raw)
    model = modelDetails(stringValue(raw.provider), stringValue(raw.model))
  }
  else content = JSON.stringify(raw.data ?? raw, null, 2)

  const durationMs = durationValue(raw)
  const usage = usageValue(raw.usage)
  return [{
    id: `${entry.id}:system`, entryId: entry.id, kind: 'system', title: labels.get(entry.type) ?? `Unknown event: ${entry.type}`,
    summary: truncate(content), content, timestamp: entry.timestamp,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usage ? { usage } : {}),
    ...(model ? { model } : {}), raw,
  }]
}

function pairTools(events: TimelineEvent[], sourceName?: string): void {
  const calls = new Map<string, TimelineEvent>()
  let previousTimestamp: number | undefined

  for (const event of events) {
    if (event.timestamp) {
      const time = new Date(event.timestamp).getTime()
      if (Number.isFinite(time)) {
        if (previousTimestamp != null) event.gapMs = Math.max(0, time - previousTimestamp)
        previousTimestamp = time
      }
    }
    if (event.kind === 'tool-call') {
      if (event.toolCallId) calls.set(event.toolCallId, event)
    }
    if (event.kind === 'tool-result' && event.toolCallId) {
      const call = calls.get(event.toolCallId)
      if (call) {
        call.pairedEventId = event.id
        event.pairedEventId = call.id
        if (call.toolDefinition) {
          event.toolDefinition = call.toolDefinition
        }
        const eventMessage = isObject(event.raw) && isObject((event.raw as RawObject).message)
          ? (event.raw as RawObject).message as RawObject
          : undefined
        const subagents = extractSubagentReferences(
          call.toolName ?? event.toolName ?? '',
          call.content,
          event.content,
          eventMessage?.details,
          sourceName,
        )
        const effectiveSubagents = subagents.length > 0
          ? subagents
          : (event.subagents ?? (event.subagent ? [event.subagent] : undefined) ?? call.subagents ?? (call.subagent ? [call.subagent] : undefined))
        if (effectiveSubagents?.length) {
          const primary = effectiveSubagents[0]
          if (!primary) throw new Error('Expected a primary subagent reference.')
          call.subagent = primary
          if (effectiveSubagents.length > 1) call.subagents = effectiveSubagents
          else delete call.subagents
          delete event.subagent
          delete event.subagents
        }
      }
    }
  }
}

function attachSubagentReference(
  event: TimelineEvent,
  reference: NonNullable<TimelineEvent['subagent']>,
  parentSourcePath?: string,
): void {
  const references = event.subagents ?? (event.subagent ? [event.subagent] : [])
  const alreadyLinked = references.some((existing) => subagentReferencesAlias(existing, reference, parentSourcePath))
  if (alreadyLinked) return

  const combined = [...references, reference]
  event.subagent = references[0] ?? reference
  if (combined.length > 1) event.subagents = combined
  else delete event.subagents
}

/**
 * Link pi-subagents' asynchronous completion notices and workflow children to
 * the tool call that launched them. Notices are separate custom_message entries,
 * so pairTools cannot associate their session references with the invocation.
 */
function linkAsyncSubagentNotifications(events: TimelineEvent[], sourceName?: string): void {
  const relativeSourceName = sourceName ? normalizeSessionRelativePath(sourceName) : undefined
  const resultsByRunId = new Map<string, TimelineEvent[]>()
  const callsById = new Map(events
    .filter((event) => event.kind === 'tool-call' && event.toolCallId)
    .map((event) => [event.id, event]))

  for (const event of events) {
    if (event.kind !== 'tool-result' || event.toolName !== 'subagent' || !isObject(event.raw)) continue
    const message = isObject(event.raw.message) ? event.raw.message : undefined
    const details = message && isObject(message.details) ? message.details : undefined
    const runId = stringValue(details?.runId)
    if (!runId) continue
    const results = resultsByRunId.get(runId) ?? []
    results.push(event)
    resultsByRunId.set(runId, results)
  }

  for (const event of events) {
    if (event.kind !== 'system' || !isObject(event.raw)
      || event.raw.type !== 'custom_message' || event.raw.customType !== 'subagent-notify') continue
    const details = isObject(event.raw.details) ? event.raw.details : undefined
    if (!Array.isArray(details?.runs)) continue

    for (const run of details.runs) {
      if (!isObject(run)) continue
      const runId = stringValue(run.runId)
      if (!runId) continue

      const matches = resultsByRunId.get(runId)
      if (matches?.length !== 1) continue
      const result = matches[0]
      if (!result) throw new Error(`Expected one subagent result for run ${runId}.`)
      const invocation = result.pairedEventId ? callsById.get(result.pairedEventId) : undefined
      if (!invocation) continue
      const resultMessage = isObject(result.raw) && isObject(result.raw.message) ? result.raw.message : undefined
      const resultDetails = resultMessage && isObject(resultMessage.details) ? resultMessage.details : undefined
      const detailToolCallId = stringValue(resultDetails?.toolCallId)
      if (detailToolCallId && detailToolCallId !== result.toolCallId) continue

      const sessionValue = stringValue(run.sessionValue)
      if (sessionValue?.toLowerCase().endsWith('.jsonl')) {
        const reference = extractSubagentReferences('subagent', {
          sessionFile: sessionValue,
          agent: run.agent,
          task: run.task,
          sessionName: run.sessionLabel,
          runId,
        }, undefined, undefined, relativeSourceName)[0]
        if (reference) attachSubagentReference(invocation, reference, relativeSourceName)
      }

      if (!Array.isArray(run.childRuns)) continue
      const outputsByRunId = new Map(
        (Array.isArray(run.childOutputs) ? run.childOutputs : [])
          .filter(isObject)
          .map((child) => [stringValue(child.runId), child] as const)
          .filter((item): item is readonly [string, RawObject] => Boolean(item[0])),
      )
      for (const childRun of run.childRuns) {
        if (!isObject(childRun)) continue
        const childRunId = stringValue(childRun.runId)
        const output = childRunId ? outputsByRunId.get(childRunId) : undefined
        const agentName = stringValue(childRun.agent) ?? stringValue(output?.agent)
        if (!childRunId || !agentName) continue

        const childSessionValue = stringValue(childRun.sessionValue) ?? stringValue(childRun.sessionFile)
        const sessionFile = childSessionValue?.toLowerCase().endsWith('.jsonl')
          ? childSessionValue
          : workflowChildTranscriptPath(childRunId, agentName, stringValue(output?.outputArtifactPath), relativeSourceName)
        if (!sessionFile) continue

        const reference = extractSubagentReferences('subagent', {
          sessionFile,
          agent: agentName,
          task: childRun.task,
          sessionName: childRun.sessionName ?? childRun.workflowKey,
          runId: childRunId,
        }, undefined, undefined, relativeSourceName)[0]
        if (reference) attachSubagentReference(invocation, reference, relativeSourceName)
      }
    }
  }
}

function groupTurns(events: TimelineEvent[]): TimelineTurn[] {
  const turns: TimelineTurn[] = []
  let current: TimelineTurn | undefined
  let turnIndex = 0
  let groupIndex = 0

  for (const event of events) {
    if (event.kind === 'user') {
      groupIndex += 1
      turnIndex += 1
      current = {
        id: `turn-${turnIndex}`,
        index: groupIndex, label: `Turn ${turnIndex}`,
        events: [], ...(event.timestamp !== undefined ? { startedAt: event.timestamp } : {}),
      }
      turns.push(current)
    } else if (!current) {
      current = { id: 'turn-setup', index: 0, label: 'Session setup', events: [] }
      turns.push(current)
    }
    if (!current) throw new Error('Timeline event was not assigned to a turn.')
    current.events.push(event)
    if (event.timestamp !== undefined) current.endedAt = event.timestamp
  }
  return turns
}

function promoteInitialRequestState(events: TimelineEvent[]): TimelineEvent[] {
  const firstRequestStateIndex = events.findIndex((event) =>
    event.observation && (event.kind === 'system-prompt' || event.kind === 'tool-definitions'))
  if (firstRequestStateIndex < 0) return events

  const hasEarlierModelOutput = events.slice(0, firstRequestStateIndex).some((event) =>
    event.kind === 'assistant' || event.kind === 'tool-call' || event.kind === 'tool-result')
  if (hasEarlierModelOutput) return events

  const firstRequestState = events[firstRequestStateIndex]
  if (!firstRequestState) throw new Error('Expected a request-state event at its discovered index.')
  const requestEntryId = firstRequestState.entryId
  const promoted = events.filter((event) => event.entryId === requestEntryId
    && event.observation && (event.kind === 'system-prompt' || event.kind === 'tool-definitions'))
    .sort((left, right) => left.kind === right.kind ? 0 : left.kind === 'system-prompt' ? -1 : 1)
  if (promoted.length === 0) return events

  const promotedIds = new Set(promoted.map((event) => event.id))
  const remaining = events.filter((event) => !promotedIds.has(event.id))
  const firstUserIndex = remaining.findIndex((event) => event.kind === 'user')
  if (firstUserIndex < 0) return events
  return [
    ...remaining.slice(0, firstUserIndex),
    ...promoted,
    ...remaining.slice(firstUserIndex),
  ]
}

/** The entry a `context_edit` points at, read from the raw record. */
function contextEditTargetId(event: TimelineEvent): string | undefined {
  if (event.kind !== 'system' || !isObject(event.raw)) return undefined
  if (stringValue(event.raw.type) !== 'context_edit') return undefined
  return stringValue(event.raw.targetId)
}

/** Picks the event that best represents an entry when jumping to it. */
const JUMP_KIND_PRIORITY: Record<string, number> = {
  assistant: 5,
  user: 4,
  'tool-result': 3,
  system: 2,
  'system-prompt': 1,
  'tool-definitions': 0,
  thinking: 0,
  'tool-call': 0,
}

export function primaryEventForEntry(events: TimelineEvent[]): TimelineEvent | undefined {
  let best: TimelineEvent | undefined
  let bestScore = -1
  for (const event of events) {
    const score = JUMP_KIND_PRIORITY[event.kind] ?? 1
    if (score > bestScore) {
      best = event
      bestScore = score
    }
  }
  return best
}

/**
 * Applies the model-context projection to the timeline.
 *
 * The projection is computed by Pi itself (see `src/server/context-projection.ts`);
 * without it nothing is marked, because "this message was not in the context" is
 * not something the raw transcript can tell on its own. Besides marking the
 * excluded rows, this connects the two ends of the story so the UI can jump in
 * both directions between each `context_edit` and its single target.
 */
function applyContextProjection(events: TimelineEvent[], projection?: ContextProjection): void {
  if (!projection) return

  const eventsByEntry = new Map<string, TimelineEvent[]>()
  for (const event of events) {
    const list = eventsByEntry.get(event.entryId)
    if (list) list.push(event)
    else eventsByEntry.set(event.entryId, [event])
  }

  for (const event of events) {
    // Request-state rows describe the Provider payload observed for an Assistant
    // request. They are not transcript entries consumed by Pi's context projection,
    // even though they share the Assistant entry id for anchoring.
    if (event.kind === 'system-prompt' || event.kind === 'tool-definitions') continue
    const exclusion = ownRecordValue(projection.excluded, event.entryId)
    if (exclusion) event.contextExclusion = exclusion
  }

  for (const event of events) {
    const targetEntryId = contextEditTargetId(event)
    if (!targetEntryId) continue
    const targetEvents = eventsByEntry.get(targetEntryId)
    const target = targetEvents ? primaryEventForEntry(targetEvents) : undefined
    event.contextEdit = {
      targetEntryId,
      targetOnBranch: Boolean(targetEvents),
    }

    // The raw content stays factual; the preview makes the target identifiable
    // without cross-referencing ids by hand.
    const lines = [`Target: ${targetEntryId}`]
    if (target) {
      const label = target.kind === 'system' ? target.title : `${target.title}`
      lines.push(`  ${label} — ${target.summary}`)
    } else {
      lines.push('  (not on this branch)')
    }
    const replacement = isObject(event.raw) ? event.raw.replacement : undefined
    lines.push(
      replacement === null
        ? 'Effect: omitted from model context'
        : 'Effect: model context replaced with:'
    )
    if (replacement !== null) {
      lines.push('', isObject(event.raw) ? contextEditReplacementText(event.raw) ?? '' : '')
    }
    event.content = lines.join('\n')
    event.summary = truncate(`Target: ${target ? target.summary : targetEntryId}`)
  }
}

export function buildSessionView(
  session: ParsedSession,
  requestedLeafId?: string | null,
  contextProjection?: ContextProjection
): SessionView {
  const leafId = requestedLeafId && session.entries.some((entry) => entry.id === requestedLeafId)
    ? requestedLeafId
    : session.currentLeafId
  const branchEntries = leafId ? getPath(session.entries, leafId) : []
  const rawByEntryId = new Map(branchEntries.map((entry) => [entry.id, entry.raw]))
  const history = replayBranchState(branchEntries)
  const timelineEvents = branchEntries.flatMap((entry) => {
    const position = history.get(entry.id)
    const state = position?.state
    const rows = entry.type === 'message'
      ? messageEvents(entry, session.sourceName)
      : systemEvents(entry)
    const effective = position?.effectiveState
    const requestStateRows: TimelineEvent[] = []
    const requestTimestamp = rows[0]?.timestamp ?? entry.timestamp
    if (effective?.prompt) {
      const changed = !effective.previousPrompt
        || !sameEffectivePrompt(effective.prompt, effective.previousPrompt)
      if (changed) {
        const isNativeFallback = effective.prompt.source === 'native-fallback'
        requestStateRows.push({
          id: `${entry.id}:${isNativeFallback ? 'native-system-prompt' : 'observed-system-prompt'}`,
          entryId: entry.id,
          kind: 'system-prompt',
          title: isNativeFallback ? 'Pi Native Prompt' : 'System Prompt',
          summary: effective.prompt.text === '' ? 'Empty system prompt' : truncate(effective.prompt.text),
          content: effective.prompt.text,
          timestamp: requestTimestamp,
          raw: effective.prompt.evidenceEntryId
            ? rawByEntryId.get(effective.prompt.evidenceEntryId) ?? entry.raw
            : entry.raw,
          effectiveState: effective,
        })
      }
    }
    if (effective?.tools) {
      const changed = !effective.previousTools
        || !sameEffectiveTools(effective.tools, effective.previousTools)
      if (changed) {
        const tools = effective.tools.tools
        const isNativeFallback = effective.tools.source === 'native-fallback'
        requestStateRows.push({
          id: `${entry.id}:${isNativeFallback ? 'native-tool-definitions' : 'observed-tool-definitions'}`,
          entryId: entry.id,
          kind: 'tool-definitions',
          title: isNativeFallback ? 'Pi Native Tool Definitions' : 'Tool Definitions',
          summary: tools.length > 0 ? `Mounted ${tools.length} API tools` : 'No active API tools',
          content: JSON.stringify(tools.map(sanitizeToolForApi), null, 2),
          timestamp: requestTimestamp,
          raw: effective.tools.evidenceEntryId
            ? rawByEntryId.get(effective.tools.evidenceEntryId) ?? entry.raw
            : entry.raw,
          toolDefinitions: tools,
          effectiveState: effective,
        })
      }
    }
    rows.unshift(...requestStateRows)
    for (const row of rows) {
      if (state) row.persistedState = state
      if (position?.observation) row.observation = position.observation
      if (effective && !row.effectiveState) row.effectiveState = effective
      if (position?.sources) row.toolSources = position.sources
      if (row.kind === 'tool-call' && row.toolName) {
        const tool = effective?.tools?.source === 'native-fallback'
          ? undefined
          : effective?.tools?.tools.find(tool => tool.name === row.toolName)
        if (tool) row.toolDefinition = { ...tool }
      }
    }
    return rows
  })
  const events = promoteInitialRequestState(timelineEvents)
  pairTools(events, session.sourceName)
  linkAsyncSubagentNotifications(events, session.sourceName)
  applyContextProjection(events, contextProjection)
  const turns = groupTurns(events)
  for (const turn of turns) {
    // Count entries, not rows: one omitted entry can expand into several events
    // (thinking, text, tool calls), and the branch summary reports entries too.
    const excluded = new Set(
      turn.events.filter((event) => event.contextExclusion).map((event) => event.entryId)
    ).size
    if (excluded > 0) turn.contextExcludedCount = excluded
  }

  const timestamps = events
    .map((event) => event.timestamp ? new Date(event.timestamp).getTime() : Number.NaN)
    .filter(Number.isFinite)
  const startedAt = session.header?.timestamp ?? events.find((event) => event.timestamp)?.timestamp
  let endedAt: string | undefined
  for (const event of events.toReversed()) {
    if (!endedAt && event.timestamp) endedAt = event.timestamp
  }
  const startMs = startedAt ? new Date(startedAt).getTime() : timestamps[0]
  const endMs = endedAt ? new Date(endedAt).getTime() : timestamps.at(-1)
  const elapsedMs = typeof startMs === 'number' && Number.isFinite(startMs)
    && typeof endMs === 'number' && Number.isFinite(endMs)
    ? Math.max(0, endMs - startMs)
    : undefined

  const stats: SessionStats = {
    // The summary describes the selected branch, not the whole JSONL tree.
    // Viewer coverage records are hidden implementation metadata and are not
    // counted as user-visible Pi session entries.
    entryCount: branchEntries.filter((entry) => !isViewerRecord(entry.raw)).length,
    turnCount: turns.filter((turn) => turn.index > 0).length,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  }

  return { branchEntries, events, turns, stats }
}
