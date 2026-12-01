import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript'
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text'
import type { SystemMessage } from '@earendil-works/pi-ai'
import type {
  EffectivePromptSnapshot,
  EffectiveDisplayState,
  EffectiveStateSource,
  EffectiveToolSnapshot,
  ObservationField,
  ObservedSystemInstruction,
  ObservedToolDeclaration,
  ParsedEntry,
  PersistedSystemState,
  RawObject,
  SupplementalObservation,
  ToolDeclarationWithSource,
  ToolSourceInfo,
} from './types'
import { readObservation } from './observation'
import { isPiSystemMessage } from './pi-system-message'
import { buildPromptComposition } from './prompt-composition'

interface LinkedObservation {
  entryId: string
  entryIndex: number
  assistantId: string
  data: SupplementalObservation
}

export interface HistoricalPosition {
  state?: PersistedSystemState
  observation?: SupplementalObservation
  observationEntryId?: string
  effectiveState?: EffectiveDisplayState
  sources?: ReadonlyMap<string, ToolSourceInfo>
}

function systemMessage(value: unknown): SystemMessage | undefined {
  return isPiSystemMessage(value) ? value : undefined
}

export function advanceNativeSystemMessage(
  current: SystemMessage | undefined,
  entry: ParsedEntry,
): { changed: boolean; message: SystemMessage | undefined } {
  const checkpoint = entry.type === 'compaction'
  const delta = checkpoint ? systemMessage(entry.raw.systemMessage)
    : entry.type === 'message' ? systemMessage(entry.raw.message) : undefined
  if (!checkpoint && !delta) return { changed: false, message: current }
  const message = delta && getCurrentSystemMessage(checkpoint || !current ? [delta] : [current, delta])
  return { changed: true, message }
}

function promptSnapshot(
  instructions: ObservedSystemInstruction[],
  state: PersistedSystemState | undefined,
  source: EffectivePromptSnapshot['source'],
  evidenceEntryId?: string,
): EffectivePromptSnapshot {
  const text = renderObservedSystemInstructions(instructions)
  return {
    text,
    instructions,
    composition: buildPromptComposition(instructions, state?.message),
    source,
    ...(evidenceEntryId ? { evidenceEntryId } : {}),
  }
}

function nativePrompt(state: PersistedSystemState | undefined, source: EffectivePromptSnapshot['source'], evidenceEntryId?: string): EffectivePromptSnapshot | undefined {
  if (!state) return
  const text = getSystemMessageText(state.message)
  return promptSnapshot([{ role: 'system', text }], state, source, evidenceEntryId)
}

function nativeFallbackPrompt(state: PersistedSystemState | undefined): EffectivePromptSnapshot | undefined {
  return nativePrompt(state, 'native-fallback', state?.entryId)
}

function sourceMap(observation: SupplementalObservation | undefined): Map<string, ToolSourceInfo | null> {
  return new Map((observation?.toolSources ?? []).map(item => [item.name, item.sourceInfo]))
}

function withSources(
  tools: readonly ToolDeclarationWithSource[],
  observation: SupplementalObservation | undefined,
): ToolDeclarationWithSource[] {
  const sources = sourceMap(observation)
  return tools.map(tool => {
    const sourceInfo = sources.get(tool.name)
    return {
      ...tool,
      ...(sourceInfo ? { sourceInfo } : {}),
    }
  })
}

function nativeTools(
  state: PersistedSystemState | undefined,
  source: EffectiveToolSnapshot['source'],
  observation?: SupplementalObservation,
  evidenceEntryId?: string,
): EffectiveToolSnapshot | undefined {
  if (!state) return
  const tools = withSources(state.message.toolsAdded ?? [], observation)
  return {
    tools,
    source,
    ...(evidenceEntryId ? { evidenceEntryId } : {}),
  }
}

function nativeFallbackTools(state: PersistedSystemState | undefined): EffectiveToolSnapshot | undefined {
  return nativeTools(state, 'native-fallback', undefined, state?.entryId)
}

function renderObservedSystemInstructions(instructions: readonly ObservedSystemInstruction[]): string {
  return instructions.map(instruction => instruction.text).join('\n\n')
}

function observedPrompt(
  value: ObservedSystemInstruction[],
  state: PersistedSystemState | undefined,
  evidenceEntryId: string,
): EffectivePromptSnapshot {
  return promptSnapshot(value, state, 'observation', evidenceEntryId)
}

function observedTools(
  value: ObservedToolDeclaration[],
  observation: SupplementalObservation,
  evidenceEntryId: string,
): EffectiveToolSnapshot {
  return {
    tools: withSources(value, observation),
    source: 'observation',
    evidenceEntryId,
  }
}

function validObservations(entries: ParsedEntry[]): {
  byAssistant: Map<string, LinkedObservation>
  byEntry: Map<string, LinkedObservation>
} {
  const index = new Map(entries.map((entry, i) => [entry.id, i]))
  const requestBoundaryPrefix = Array.from<number>({ length: entries.length + 1 }).fill(0)
  for (const [entryIndex, entry] of entries.entries()) {
    const message = entry.raw.message as RawObject | undefined
    const isBoundary = entry.type === 'compaction'
      || entry.type === 'message' && ['assistant', 'system'].includes(String(message?.role))
    requestBoundaryPrefix[entryIndex + 1] = (requestBoundaryPrefix[entryIndex] ?? 0) + (isBoundary ? 1 : 0)
  }
  const byAssistant = new Map<string, LinkedObservation>()
  const byEntry = new Map<string, LinkedObservation>()
  const ambiguous = new Set<string>()

  for (const [entryIndex, entry] of entries.entries()) {
    const observation = readObservation(entry.raw)
    if (!observation) continue
    const anchor = index.get(observation.anchorEntryId)
    const assistant = index.get(observation.assistantEntryId)
    if (anchor === undefined || assistant === undefined || !(anchor < assistant && assistant < entryIndex)) continue
    const target = entries[assistant]
    if (!target) throw new Error(`Indexed assistant entry ${observation.assistantEntryId} is missing.`)
    const message = target.raw.message as RawObject | undefined
    if (target.type !== 'message' || message?.role !== 'assistant'
      || message.stopReason === 'error' || message.stopReason === 'aborted') continue
    const interveningBoundaries = (requestBoundaryPrefix[assistant] ?? 0) - (requestBoundaryPrefix[anchor + 1] ?? 0)
    if (interveningBoundaries > 0) continue

    const linked = { entryId: entry.id, entryIndex, assistantId: target.id, data: observation }
    if (byAssistant.has(target.id)) ambiguous.add(target.id)
    else byAssistant.set(target.id, linked)
    byEntry.set(entry.id, linked)
  }
  for (const assistantId of ambiguous) {
    const linked = byAssistant.get(assistantId)
    if (linked) byEntry.delete(linked.entryId)
    byAssistant.delete(assistantId)
  }
  for (const [entryId, linked] of byEntry) {
    if (!byAssistant.has(linked.assistantId)) byEntry.delete(entryId)
  }
  return { byAssistant, byEntry }
}

function independentReference<T>(
  field: ObservationField<T>,
  current: LinkedObservation,
  byEntry: ReadonlyMap<string, LinkedObservation>,
  select: (observation: SupplementalObservation) => ObservationField<T>,
): LinkedObservation | undefined {
  if (field.kind !== 'reference') return
  const target = byEntry.get(field.entryId)
  if (!target || target.entryIndex >= current.entryIndex) return
  const targetField = select(target.data)
  return targetField.kind === 'value' || targetField.kind === 'native' ? target : undefined
}

function resolvePrompt(
  linked: LinkedObservation | undefined,
  nativeState: PersistedSystemState | undefined,
  nativeByAssistant: ReadonlyMap<string, PersistedSystemState | undefined>,
  observationsByEntry: ReadonlyMap<string, LinkedObservation>,
): EffectivePromptSnapshot | undefined {
  if (!linked) return nativeFallbackPrompt(nativeState)
  const field = linked.data.system
  if (field.kind === 'native') return nativePrompt(nativeState, 'native-observation', linked.entryId)
  if (field.kind === 'value') return observedPrompt(field.value, nativeState, linked.entryId)
  if (field.kind === 'reference') {
    const target = independentReference(field, linked, observationsByEntry, observation => observation.system)
    if (target) {
      const targetField = target.data.system
      if (targetField.kind === 'value') return observedPrompt(targetField.value, nativeState, linked.entryId)
      const targetNative = nativeByAssistant.get(target.assistantId)
      const resolved = nativePrompt(targetNative, 'observation', linked.entryId)
      if (resolved) return promptSnapshot(resolved.instructions, nativeState, 'observation', linked.entryId)
    }
  }
  return nativeFallbackPrompt(nativeState)
}

function resolveTools(
  linked: LinkedObservation | undefined,
  nativeState: PersistedSystemState | undefined,
  nativeByAssistant: ReadonlyMap<string, PersistedSystemState | undefined>,
  observationsByEntry: ReadonlyMap<string, LinkedObservation>,
): EffectiveToolSnapshot | undefined {
  if (!linked) return nativeFallbackTools(nativeState)
  const field = linked.data.tools
  if (field.kind === 'native') return nativeTools(nativeState, 'native-observation', linked.data, linked.entryId)
  if (field.kind === 'value') return observedTools(field.value, linked.data, linked.entryId)
  if (field.kind === 'reference') {
    const target = independentReference(field, linked, observationsByEntry, observation => observation.tools)
    if (target) {
      const targetField = target.data.tools
      if (targetField.kind === 'value') return observedTools(targetField.value, linked.data, linked.entryId)
      const resolved = nativeTools(nativeByAssistant.get(target.assistantId), 'observation', linked.data, linked.entryId)
      if (resolved) return resolved
    }
  }
  return nativeFallbackTools(nativeState)
}

function evidenceClass(source: EffectiveStateSource): 'request' | 'native-fallback' {
  return source === 'native-fallback' ? 'native-fallback' : 'request'
}

function comparablePrevious<T extends { source: EffectiveStateSource }>(
  current: T | undefined,
  previous: T | undefined,
): T | undefined {
  return current && previous && evidenceClass(current.source) === evidenceClass(previous.source)
    ? previous
    : undefined
}

function toolSourcesFromEffective(
  effective: EffectiveToolSnapshot | undefined,
): ReadonlyMap<string, ToolSourceInfo> | undefined {
  if (!effective) return
  const sources = new Map<string, ToolSourceInfo>()
  for (const tool of effective.tools) {
    if (tool.sourceInfo) sources.set(tool.name, tool.sourceInfo)
  }
  return sources
}

/**
 * 沿已选分支重放原生持久化状态，并在 Assistant 位置独立解析请求观测。
 * 可靠请求观测优先；字段缺失、Unknown 或引用失效时，保留明确标识的
 * Pi 原生 fallback 供历史分析。Fallback 只是展示替代值，不是请求观测事实。
 */
export function replayBranchState(entries: ParsedEntry[]): Map<string, HistoricalPosition> {
  const { byAssistant, byEntry } = validObservations(entries)
  const nativeHistory = new Map<string, PersistedSystemState | undefined>()
  const nativeByAssistant = new Map<string, PersistedSystemState | undefined>()
  let state: PersistedSystemState | undefined
  let lastKnown: PersistedSystemState | undefined

  for (const entry of entries) {
    const transition = advanceNativeSystemMessage(state?.message, entry)
    if (transition.changed) {
      const previous = lastKnown
      state = transition.message
        ? { entryId: entry.id, message: transition.message, ...(previous ? { previous: { entryId: previous.entryId, message: previous.message } } : {}) }
        : undefined
      if (state) lastKnown = state
    }
    nativeHistory.set(entry.id, state)
    const rawMessage = entry.raw.message as RawObject | undefined
    if (entry.type === 'message' && rawMessage?.role === 'assistant') nativeByAssistant.set(entry.id, state)
  }

  const history = new Map<string, HistoricalPosition>()
  let previousPrompt: EffectivePromptSnapshot | undefined
  let previousTools: EffectiveToolSnapshot | undefined
  for (const entry of entries) {
    const nativeState = nativeHistory.get(entry.id)
    const rawMessage = entry.raw.message as RawObject | undefined
    const isAssistant = entry.type === 'message' && rawMessage?.role === 'assistant'
    const linked = isAssistant ? byAssistant.get(entry.id) : undefined
    let effectiveState: EffectiveDisplayState | undefined
    let sources: ReadonlyMap<string, ToolSourceInfo> | undefined

    if (isAssistant) {
      const prompt = resolvePrompt(linked, nativeState, nativeByAssistant, byEntry)
      const tools = resolveTools(linked, nativeState, nativeByAssistant, byEntry)
      const comparablePrompt = comparablePrevious(prompt, previousPrompt)
      const comparableTools = comparablePrevious(tools, previousTools)
      effectiveState = {
        ...(prompt ? { prompt } : {}),
        ...(tools ? { tools } : {}),
        ...(comparablePrompt ? { previousPrompt: comparablePrompt } : {}),
        ...(comparableTools ? { previousTools: comparableTools } : {}),
      }
      previousPrompt = prompt
      previousTools = tools
      sources = toolSourcesFromEffective(tools)
    }

    history.set(entry.id, {
      ...(nativeState ? { state: nativeState } : {}),
      ...(linked ? { observation: linked.data, observationEntryId: linked.entryId } : {}),
      ...(effectiveState ? { effectiveState } : {}),
      ...(sources ? { sources } : {}),
    })
  }
  return history
}
