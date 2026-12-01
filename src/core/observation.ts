import type {
  ObservationField,
  ObservedSystemInstruction,
  ObservedToolDeclaration,
  RawObject,
  SupplementalObservation,
  ToolSourceInfo,
} from './types'
import { isObject } from './value'

export const OBSERVATION_TYPE = 'pi-session-viewer.observation'

const OBSERVATION_DATA_KEYS = new Set([
  'schemaVersion',
  'piVersion',
  'anchorEntryId',
  'assistantEntryId',
  'system',
  'tools',
  'toolSources',
])
const OBSERVED_TOOL_KEYS = new Set(['name', 'description', 'parameters', 'request'])
const TOOL_SOURCE_ITEM_KEYS = new Set(['name', 'sourceInfo'])
const TOOL_SOURCE_INFO_KEYS = new Set(['path', 'source', 'scope', 'origin', 'baseDir'])

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isViewerRecord(raw: RawObject): boolean {
  return raw.type === 'custom' && raw.customType === OBSERVATION_TYPE
}

function field<T>(value: unknown, validateValue: (value: unknown) => value is T): value is ObservationField<T> {
  if (!isObject(value) || typeof value.kind !== 'string') return false
  if (value.kind === 'native' || value.kind === 'unknown') return Object.keys(value).length === 1
  if (value.kind === 'reference') return isNonBlankString(value.entryId)
    && Object.keys(value).every(key => key === 'kind' || key === 'entryId')
  if (value.kind === 'value') return validateValue(value.value)
    && Object.keys(value).every(key => key === 'kind' || key === 'value')
  return false
}

function observationField<T>(
  value: unknown,
  validateValue: (value: unknown) => value is T,
): ObservationField<T> {
  return field(value, validateValue) ? value : { kind: 'unknown' }
}

function instructions(value: unknown): value is ObservedSystemInstruction[] {
  return Array.isArray(value) && value.every(item => isObject(item)
    && (item.role === 'system' || item.role === 'developer')
    && typeof item.text === 'string'
    && Object.keys(item).every(key => key === 'role' || key === 'text'))
}

function observedRequestToolName(request: RawObject): string | undefined {
  if (request.type === 'function' && isObject(request.function)
    && isNonBlankString(request.function.name)) return request.function.name
  if (request.type === 'custom' && isObject(request.custom)
    && isNonBlankString(request.custom.name)) return request.custom.name
  if (isObject(request.toolSpec) && isNonBlankString(request.toolSpec.name)) return request.toolSpec.name
  return isNonBlankString(request.name) ? request.name : undefined
}

function tools(value: unknown): value is ObservedToolDeclaration[] {
  if (!Array.isArray(value)) return false
  const names = new Set<string>()
  for (const item of value) {
    if (!isObject(item) || !isNonBlankString(item.name)
      || !isObject(item.request) || observedRequestToolName(item.request) !== item.name
      || names.has(item.name)
      || ('description' in item && typeof item.description !== 'string')
      || Object.keys(item).some(key => !OBSERVED_TOOL_KEYS.has(key))) return false
    names.add(item.name)
  }
  return true
}

function sourceInfo(value: unknown): value is ToolSourceInfo {
  if (!isObject(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0
    && keys.every(key => TOOL_SOURCE_INFO_KEYS.has(key) && isNonBlankString(value[key]))
}

function toolSources(value: unknown): SupplementalObservation['toolSources'] {
  if (!Array.isArray(value)) return
  const names = new Set<string>()
  const result: NonNullable<SupplementalObservation['toolSources']> = []
  for (const item of value) {
    if (!isObject(item) || !isNonBlankString(item.name) || names.has(item.name)
      || Object.keys(item).some(key => !TOOL_SOURCE_ITEM_KEYS.has(key))
      || (item.sourceInfo !== null && !sourceInfo(item.sourceInfo))) return
    names.add(item.name)
    result.push({
      name: item.name,
      sourceInfo: item.sourceInfo,
    })
  }
  return result
}

export function readObservation(raw: unknown): SupplementalObservation | undefined {
  if (!isObject(raw) || raw.type !== 'custom' || raw.customType !== OBSERVATION_TYPE || !isObject(raw.data)) return
  const data = raw.data
  if (data.schemaVersion !== 2
    || Object.keys(data).some(key => !OBSERVATION_DATA_KEYS.has(key))
    || ('piVersion' in data && !isNonBlankString(data.piVersion))
    || !isNonBlankString(data.anchorEntryId) || !isNonBlankString(data.assistantEntryId)) return
  const sources = toolSources(data.toolSources)
  return {
    schemaVersion: 2,
    ...(typeof data.piVersion === 'string' ? { piVersion: data.piVersion } : {}),
    anchorEntryId: data.anchorEntryId,
    assistantEntryId: data.assistantEntryId,
    system: observationField(data.system, instructions),
    tools: observationField(data.tools, tools),
    ...(sources ? { toolSources: sources } : {}),
  }
}
