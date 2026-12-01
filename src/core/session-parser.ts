import { SUPPORTED_SESSION_VERSION } from './types'
import type {
  BranchOption,
  ParsedEntry,
  ParsedSession,
  ParseWarning,
  SessionHeader,
} from './types'
import { messageContentText, truncate } from './format'
import { isPiSystemMessage } from './pi-system-message'
import { isObject, stringValue } from './value'

/**
 * Entry types this parser models. Asserted against Pi's own
 * `docs/session-format.md` by `tests/pi-entry-contract.test.ts`, so a new Pi
 * entry type cannot silently degrade into an "Unknown event" row.
 */
export const KNOWN_ENTRY_TYPES = new Set([
  'message',
  'model_change',
  'thinking_level_change',
  'compaction',
  'branch_summary',
  'context_edit',
  'usage',
  'custom',
  'custom_message',
  'label',
  'session_info',
])

export function hasValidSessionReplayPayload(type: string, raw: Record<string, unknown>): boolean {
  if (type === 'message') {
    if (!isObject(raw.message)) return false
    return raw.message.role !== 'system' || isPiSystemMessage(raw.message)
  }
  if (type === 'compaction') {
    return raw.systemMessage === undefined || isPiSystemMessage(raw.systemMessage)
  }
  if (type === 'context_edit') {
    if (!stringValue(raw.targetId)?.trim()) return false
    if (raw.replacement === null) return true
    if (!isObject(raw.replacement) || !Object.hasOwn(raw.replacement, 'content')) return false
    return typeof raw.replacement.content === 'string' || Array.isArray(raw.replacement.content)
  }
  return true
}

export function readSessionEntryIdentity(
  raw: Record<string, unknown>,
): Pick<ParsedEntry, 'id' | 'parentId' | 'type' | 'timestamp'> | undefined {
  const id = stringValue(raw.id)
  const type = stringValue(raw.type)
  const parentId = raw.parentId === null ? null : stringValue(raw.parentId)
  const timestamp = stringValue(raw.timestamp)
  if (!id?.trim() || !type?.trim() || parentId === undefined || parentId?.trim().length === 0 || !timestamp?.trim()) {
    return undefined
  }
  return { id, parentId, type, timestamp }
}

export function isValidSessionHeader(value: unknown): value is SessionHeader {
  if (!isObject(value)) return false
  return value.type === 'session'
    && value.version === SUPPORTED_SESSION_VERSION
    && typeof value.id === 'string'
    && value.id.trim().length > 0
    && typeof value.timestamp === 'string'
    && value.timestamp.trim().length > 0
    && typeof value.cwd === 'string'
    && value.cwd.trim().length > 0
    && (value.parentSession === undefined
      || (typeof value.parentSession === 'string' && value.parentSession.trim().length > 0))
}

function getPathFromIndex(
  byId: ReadonlyMap<string, ParsedEntry>,
  leafId: string,
  warnings?: ParseWarning[],
): ParsedEntry[] {
  const path: ParsedEntry[] = []
  const seen = new Set<string>()
  let cursor: ParsedEntry | undefined = byId.get(leafId)

  while (cursor) {
    if (seen.has(cursor.id)) {
      if (warnings && !warnings.some((warning) => warning.code === 'cycle' && warning.line === cursor?.line)) {
        warnings.push({ code: 'cycle', line: cursor.line, message: `Cycle detected at line ${cursor.line} on parentId; path stopped here.` })
      }
      break
    }
    seen.add(cursor.id)
    path.push(cursor)
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
  }

  return path.toReversed()
}

export function createSessionPathResolver(entries: ParsedEntry[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  return (leafId: string, warnings?: ParseWarning[]): ParsedEntry[] => getPathFromIndex(byId, leafId, warnings)
}

export function getPath(entries: ParsedEntry[], leafId: string, warnings?: ParseWarning[]): ParsedEntry[] {
  return createSessionPathResolver(entries)(leafId, warnings)
}

function buildBranches(
  entries: ParsedEntry[],
  currentLeafId: string | null,
): BranchOption[] {
  if (!entries.length) return []
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const parentIds = new Set(entries.map((entry) => entry.parentId).filter((value): value is string => Boolean(value)))
  const leaves = entries.filter((entry) => !parentIds.has(entry.id))
  const labelByTarget = new Map<string, string>()
  const nearestLabelByEntry = new Map<string, string | undefined>()

  for (const entry of entries) {
    if (entry.type === 'label') {
      const targetId = stringValue(entry.raw.targetId)
      const label = stringValue(entry.raw.label)
      if (targetId && label) labelByTarget.set(targetId, label)
    }
  }

  const nearestLabel = (leafId: string): string | undefined => {
    const chain: ParsedEntry[] = []
    const seen = new Set<string>()
    let cursor = byId.get(leafId)
    let resolved: string | undefined

    while (cursor) {
      if (nearestLabelByEntry.has(cursor.id)) {
        resolved = nearestLabelByEntry.get(cursor.id)
        break
      }
      if (seen.has(cursor.id)) break
      seen.add(cursor.id)
      chain.push(cursor)
      const label = labelByTarget.get(cursor.id)
      if (label) {
        resolved = label
        break
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }
    for (const entry of chain) nearestLabelByEntry.set(entry.id, resolved)
    return resolved
  }

  const ordered = leaves.sort((a, b) => {
    if (a.id === currentLeafId) return -1
    if (b.id === currentLeafId) return 1
    return b.timestamp.localeCompare(a.timestamp)
  })

  return ordered.map((leaf, index) => {
    const named = nearestLabel(leaf.id)
    const isCurrent = leaf.id === currentLeafId
    let label = named
    if (!label) label = isCurrent ? 'Current branch' : `Historical branch ${index + (currentLeafId ? 0 : 1)}`
    return {
      leafId: leaf.id,
      label,
      labelSource: named ? 'recorded' : 'generated',
      timestamp: leaf.timestamp,
      isCurrent,
    }
  })
}

function warnParentCycles(entries: ParsedEntry[], warnings: ParseWarning[]): void {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const resolved = new Set<string>()

  for (const entry of entries) {
    if (resolved.has(entry.id)) continue
    const chain: ParsedEntry[] = []
    const position = new Map<string, number>()
    let cursor: ParsedEntry | undefined = entry

    while (cursor && !resolved.has(cursor.id)) {
      const cycleStart = position.get(cursor.id)
      if (cycleStart !== undefined) {
        warnings.push({
          code: 'cycle',
          line: cursor.line,
          message: `Cycle detected at line ${cursor.line} on parentId; path stopped here.`,
        })
        break
      }
      position.set(cursor.id, chain.length)
      chain.push(cursor)
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined
    }

    for (const item of chain) resolved.add(item.id)
  }
}

export function parseSessionJsonl(content: string, sourceName = 'Local file'): ParsedSession {
  const warnings: ParseWarning[] = []
  const entries: ParsedEntry[] = []
  const seenIds = new Set<string>()
  let header: SessionHeader | null = null

  for (const [lineIndex, sourceLine] of content.split(/\r?\n/).entries()) {
    const line = sourceLine.trim()
    if (!line) continue
    const lineNumber = lineIndex + 1
    let raw: unknown

    try {
      raw = JSON.parse(line)
    } catch {
      warnings.push({ code: 'invalid-json', line: lineNumber, message: `Line ${lineNumber} is not valid JSON; skipped.` })
      continue
    }

    if (!isObject(raw)) {
      warnings.push({ code: 'invalid-entry', line: lineNumber, message: `Line ${lineNumber} is not a JSON object; skipped.` })
      continue
    }

    if (raw.type === 'session') {
      if (lineNumber !== 1) {
        const message = header
          ? `Unexpected additional session header at line ${lineNumber}; skipped.`
          : `Session header must be the first line; header at line ${lineNumber} was skipped.`
        warnings.push({ code: 'invalid-header', line: lineNumber, message })
      } else if (isValidSessionHeader(raw)) {
        header = raw
      } else {
        warnings.push({ code: 'invalid-header', line: lineNumber, message: `Line ${lineNumber} is not a valid session header; skipped.` })
      }
      continue
    }

    const identity = readSessionEntryIdentity(raw)
    if (!identity) {
      warnings.push({
        code: 'invalid-entry',
        line: lineNumber,
        message: `Line ${lineNumber} does not match the current Pi session entry shape; skipped.`,
      })
      continue
    }
    const { id, parentId, type, timestamp } = identity
    if (KNOWN_ENTRY_TYPES.has(type) && !hasValidSessionReplayPayload(type, raw)) {
      warnings.push({
        code: 'invalid-entry',
        line: lineNumber,
        message: `Line ${lineNumber} has an invalid ${type} payload for the current Pi session format; skipped.`,
      })
      continue
    }
    if (seenIds.has(id)) {
      warnings.push({ code: 'duplicate-id', line: lineNumber, message: `Duplicate id "${id}" at line ${lineNumber}; skipped.` })
      continue
    }
    seenIds.add(id)
    if (!KNOWN_ENTRY_TYPES.has(type)) {
      warnings.push({ code: 'unknown-type', line: lineNumber, message: `Unknown event type "${type}" at line ${lineNumber}; preserved.` })
    }

    entries.push({
      id,
      parentId,
      type,
      timestamp,
      line: lineNumber,
      raw,
    })
  }

  if (!header && !warnings.some((warning) => warning.code === 'invalid-header')) {
    warnings.unshift({ code: 'invalid-header', message: 'Missing session header entry; parsed remaining entries.' })
  }

  const ids = new Set(entries.map((entry) => entry.id))
  for (const entry of entries) {
    if (entry.parentId && !ids.has(entry.parentId)) {
      warnings.push({
        code: 'missing-parent',
        line: entry.line,
        message: `Line ${entry.line} references non-existent parentId "${entry.parentId}".`,
      })
    }
  }

  const currentLeafId = entries.at(-1)?.id ?? null
  warnParentCycles(entries, warnings)
  const branches = buildBranches(entries, currentLeafId)
  return {
    sourceName,
    header,
    entries,
    warnings,
    branches,
    currentLeafId,
  }
}

function getSessionFallbackTitle(session: ParsedSession): string {
  // The first user message on the current branch, read from the entry list. A
  // title is shown on every render, so this path must avoid building the full
  // timeline view for multi-megabyte sessions.
  if (!session.currentLeafId) return session.sourceName
  for (const entry of getPath(session.entries, session.currentLeafId)) {
    if (entry.type !== 'message') continue
    const message = isObject(entry.raw.message) ? entry.raw.message : {}
    if (message.role !== 'user') continue
    return truncate(messageContentText(message.content))
  }
  return session.sourceName
}

export function getSessionTitle(session: ParsedSession): string {
  // Pi's getSessionName() uses the latest session_info entry only. An empty name
  // explicitly clears an older title, so we must stop at the first entry rather
  // than keep searching for an earlier non-empty name.
  for (const entry of session.entries.toReversed()) {
    if (entry.type !== 'session_info') continue
    const name = typeof entry.raw.name === 'string' ? entry.raw.name.trim() : ''
    return name || getSessionFallbackTitle(session)
  }
  return getSessionFallbackTitle(session)
}
