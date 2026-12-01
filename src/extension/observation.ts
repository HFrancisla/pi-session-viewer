import type { ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent'
import type { SystemMessage } from '@earendil-works/pi-ai'
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text'
import { OBSERVATION_TYPE, readObservation } from '../core/observation'
import { advanceNativeSystemMessage } from '../core/native-state'
import { sanitizeToolForApi } from '../core/tool-provenance'
import type {
  ObservationField,
  ObservedSystemInstruction,
  ObservedToolDeclaration,
  ParsedEntry,
  SupplementalObservation,
  ToolSourceInfo,
} from '../core/types'
import { canonicalJson, isObject, sameJson } from '../core/value'
import { resolvePiVersion } from '../host/pi-runtime'
import { extractRequestState } from './request-observation'

interface PendingRequest {
  sessionId: string
  anchorEntryId: string
  systemInstructions?: ObservedSystemInstruction[]
  tools?: ObservedToolDeclaration[]
  toolSources?: Array<{ name: string; sourceInfo: ToolSourceInfo | null }>
}

function copySourceInfo(value: unknown): ToolSourceInfo | undefined {
  if (!isObject(value)) return
  const result: ToolSourceInfo = {}
  for (const key of ['path', 'source', 'scope', 'origin', 'baseDir'] as const) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim().length > 0) result[key] = candidate
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function findPriorValueReference<T>(
  references: ReadonlyMap<string, string>,
  value: T,
): string | undefined {
  const key = canonicalJson(value)
  return key === undefined ? undefined : references.get(key)
}

function systemField(
  value: ObservedSystemInstruction[] | undefined,
  nativeText: string | undefined,
  references: ReadonlyMap<string, string>,
): ObservationField<ObservedSystemInstruction[]> {
  if (value === undefined) return { kind: 'unknown' }
  if (nativeText !== undefined && value.length === 1) {
    const [instruction] = value
    if (instruction?.role === 'system' && instruction.text === nativeText) return { kind: 'native' }
  }
  const entryId = findPriorValueReference(references, value)
  return entryId ? { kind: 'reference', entryId } : { kind: 'value', value }
}

function toolsField(
  value: ObservedToolDeclaration[] | undefined,
  nativeTools: unknown[] | undefined,
  references: ReadonlyMap<string, string>,
): ObservationField<ObservedToolDeclaration[]> {
  if (value === undefined) return { kind: 'unknown' }
  if (nativeTools !== undefined && value.length === nativeTools.length
    && value.every((tool, index) => {
      const nativeTool = nativeTools[index]
      return nativeTool !== undefined && sameJson(tool.request, nativeTool)
    })) {
    return { kind: 'native' }
  }
  const entryId = findPriorValueReference(references, value)
  return entryId ? { kind: 'reference', entryId } : { kind: 'value', value }
}

/** 在 Provider Payload 已生成后立即复制 Viewer 所需的请求态事实，不修改请求。 */
export default function registerObservation(pi: ExtensionAPI): void {
  let request: PendingRequest | undefined
  let referencesEnabled = false
  let replayedBranchIds: string[] = []
  let nativeMessage: SystemMessage | undefined
  const systemReferences = new Map<string, string>()
  const toolReferences = new Map<string, string>()
  const resetRound = () => { request = undefined }
  const resetBranch = () => {
    resetRound()
    referencesEnabled = false
    replayedBranchIds = []
    nativeMessage = undefined
    systemReferences.clear()
    toolReferences.clear()
  }

  const indexObservation = (entry: SessionEntry): void => {
    const observation = readObservation(entry)
    if (!observation) return
    if (observation.system.kind === 'value') {
      const key = canonicalJson(observation.system.value)
      if (key !== undefined) systemReferences.set(key, entry.id)
    }
    if (observation.tools.kind === 'value') {
      const key = canonicalJson(observation.tools.value)
      if (key !== undefined) toolReferences.set(key, entry.id)
    }
  }

  const advanceBranch = (branch: readonly SessionEntry[], throughIndex: number): SystemMessage | undefined => {
    const prefixStillMatches = replayedBranchIds.length <= throughIndex + 1
      && (replayedBranchIds.length === 0
        || branch[replayedBranchIds.length - 1]?.id === replayedBranchIds.at(-1))
    if (!prefixStillMatches) resetBranch()

    for (let index = replayedBranchIds.length; index <= throughIndex; index += 1) {
      const entry = branch[index]
      if (!entry) break
      const parsed: ParsedEntry = {
        id: entry.id,
        parentId: entry.parentId,
        type: entry.type,
        timestamp: entry.timestamp,
        line: index + 1,
        raw: { ...entry },
      }
      nativeMessage = advanceNativeSystemMessage(nativeMessage, parsed).message
      indexObservation(entry)
      replayedBranchIds.push(entry.id)
    }
    return nativeMessage
  }

  pi.on('session_start', resetBranch)
  pi.on('session_tree', resetBranch)
  pi.on('turn_start', resetRound)
  pi.on('agent_settled', resetRound)

  pi.on('before_provider_request', (event, ctx) => {
    // 同一次模型调用的重试会生成新的候选；只有随后成功完成并能
    // 与 Assistant 可靠关联的最后候选会进入会话文件。
    request = undefined
    const anchorEntryId = ctx.sessionManager.getLeafId()
    if (!anchorEntryId) return

    const extracted = extractRequestState(event.payload, ctx.model?.api)
    let toolSources: PendingRequest['toolSources']
    if (extracted.tools !== undefined) {
      const registered = new Map(pi.getAllTools().map(tool => [tool.name, copySourceInfo(tool.sourceInfo)]))
      toolSources = extracted.tools.map(tool => ({
        name: tool.name,
        sourceInfo: registered.get(tool.name) ?? null,
      }))
    }
    request = {
      sessionId: ctx.sessionManager.getSessionId(),
      anchorEntryId,
      ...(extracted.systemInstructions !== undefined ? { systemInstructions: extracted.systemInstructions } : {}),
      ...(extracted.tools !== undefined ? { tools: extracted.tools } : {}),
      ...(toolSources !== undefined ? { toolSources } : {}),
    }
  })

  pi.on('turn_end', (event, ctx) => {
    const pending = request
    resetRound()
    if (!pending || event.message.role !== 'assistant' || event.outcome !== 'completed'
      || pending.sessionId !== ctx.sessionManager.getSessionId()) return

    const branch = ctx.sessionManager.getBranch()
    const anchorIndex = branch.findIndex(entry => entry.id === pending.anchorEntryId)
    const assistantIndex = branch.findIndex(entry => entry.id === event.messageEntryId)
    if (anchorIndex < 0 || assistantIndex <= anchorIndex
      || branch.slice(anchorIndex + 1, assistantIndex).some(entry => entry.type === 'compaction'
        || entry.type === 'message' && ['assistant', 'system'].includes(entry.message.role))) return

    const piVersion = resolvePiVersion()
    const native = advanceBranch(branch, assistantIndex)
    const nativeText = native ? getSystemMessageText(native) : undefined
    const nativeTools = native?.toolsAdded?.map(tool => sanitizeToolForApi(tool))

    const observation: SupplementalObservation = {
      schemaVersion: 2,
      ...(piVersion ? { piVersion } : {}),
      anchorEntryId: pending.anchorEntryId,
      assistantEntryId: event.messageEntryId,
      system: systemField(pending.systemInstructions, nativeText, referencesEnabled ? systemReferences : new Map()),
      tools: toolsField(pending.tools, nativeTools, referencesEnabled ? toolReferences : new Map()),
      ...(pending.toolSources !== undefined ? { toolSources: pending.toolSources } : {}),
    }
    pi.appendEntry(OBSERVATION_TYPE, observation)
    referencesEnabled = true
  })
}
