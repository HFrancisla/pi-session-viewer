import { encodeSessionToken } from './session-token'
import type { RawObject, SubagentReference } from './types'
import { isObject } from './value'

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

const SUBAGENT_TOOL_REGEX = /(?:subagent|child_agent|spawn_agent|run_agent|agent_runner|subagent_wait|subagent_supervisor|^agent$|^task$)/i

const SUBAGENT_FILE_PATH_REGEX = /(?:^|[\s"'`([<{])([a-zA-Z0-9_\-./]*subagent-artifacts\/[a-zA-Z0-9_\-./]+\.jsonl)(?:$|[\s"'`)\]>}])/i
const GENERIC_JSONL_PATH_REGEX = /(?:^|[\s"'`([<{])([a-zA-Z0-9_\-./]+\.jsonl)(?:$|[\s"'`)\]>}])/i

export function normalizeSessionRelativePath(rawPath: string, parentSourcePath?: string): string {
  let cleaned = rawPath.replace(/\\/g, '/').trim()

  // 1. If absolute or relative path containing .pi/agent/sessions/
  const piSessionsMatch = cleaned.match(/(?:^|\/)\.pi\/agent\/sessions\/(.+)$/)
  if (piSessionsMatch?.[1]) {
    return piSessionsMatch[1].replace(/^\/+/, '')
  }

  // 2. If parentSourcePath is provided (e.g. "--project--/2026-09-19...jsonl")
  if (parentSourcePath) {
    const parentCleaned = parentSourcePath.replace(/\\/g, '/').replace(/^\/+/, '')
    const parentDir = parentCleaned.includes('/') ? parentCleaned.slice(0, parentCleaned.lastIndexOf('/')) : ''

    if (parentDir) {
      const directMatch = cleaned === parentDir || cleaned.startsWith(`${parentDir}/`)
      const nestedMarker = `/${parentDir}/`
      const nestedMatch = cleaned.indexOf(nestedMarker)
      const trailingMatch = cleaned.endsWith(`/${parentDir}`)
        ? cleaned.length - parentDir.length
        : -1
      const parentStart = directMatch
        ? 0
        : nestedMatch >= 0
          ? nestedMatch + 1
          : trailingMatch
      if (parentStart >= 0) {
        return cleaned.slice(parentStart).replace(/^\/+/, '')
      }
      if (!directMatch && !cleaned.startsWith('/')) {
        return `${parentDir}/${cleaned.replace(/^\.\//, '')}`
      }
    }
  }

  return cleaned.replace(/^\.\//, '').replace(/^\/+/, '')
}

function extractFilePathCandidate(value: unknown, isSubagentTool: boolean): string | undefined {
  if (typeof value !== 'string') return undefined
  // Both patterns require a literal ('subagent-artifacts/' or '.jsonl'), so a
  // native substring search can rule out a whole-string regex scan. Tool output
  // runs to megabytes and almost never names a session file.
  // A path quoted in arbitrary tool output (for example a grep match) is not
  // evidence that the tool launched a subagent. Structured session fields are
  // handled separately; free-text paths are only trusted for known subagent tools.
  if (!isSubagentTool) return undefined
  const mentionsSubagentPath = value.includes('subagent-artifacts')
  if (!mentionsSubagentPath && !value.includes('.jsonl')) return undefined
  const subagentMatch = value.match(SUBAGENT_FILE_PATH_REGEX)
  if (subagentMatch?.[1]) return subagentMatch[1]

  if (isSubagentTool) {
    const genericMatch = value.match(GENERIC_JSONL_PATH_REGEX)
    if (genericMatch?.[1]) return genericMatch[1]
  }
  return undefined
}

function extractTargetFileFromObject(obj: RawObject, isSubagentTool: boolean): string | undefined {
  const directFields = [
    'sessionFile',
    'sessionPath',
    'subagentFile',
    'subagentSession',
    'targetFile',
    'childSession',
    'childSessionFile',
    'sessionId',
    'session',
  ]

  for (const field of directFields) {
    if (field === 'sessionId' && !isSubagentTool) continue
    const val = obj[field]
    if (typeof val === 'string') {
      const candidate = extractFilePathCandidate(val, isSubagentTool || field.toLowerCase().includes('subagent'))
      if (candidate) return candidate
      if (val.endsWith('.jsonl')) return val
      if (val.includes('subagent-artifacts')) {
        return val.endsWith('.jsonl') ? val : `${val}.jsonl`
      }
    }
  }
  return undefined
}

/**
 * Strings longer than this are never parsed: a failed `JSON.parse` still reads the
 * whole string, and tool results of this size are prose, not a session reference.
 */
const MAX_JSON_PARSE_LENGTH = 1_000_000

function parsePossibleJson(value: unknown): RawObject | undefined {
  if (isObject(value)) return value
  if (typeof value !== 'string' || value.length > MAX_JSON_PARSE_LENGTH) return undefined
  // Only an object literal can carry a session reference; skipping everything
  // else avoids parsing (and failing on) arbitrary tool output.
  if (value.trimStart().charAt(0) !== '{') return undefined
  try {
    const parsed = JSON.parse(value)
    if (isObject(parsed)) return parsed
  } catch {
    // Not JSON; nothing to extract.
  }
  return undefined
}

function createReferenceFromItem(
  item: RawObject,
  argsObj?: RawObject,
  toolName?: string,
  parentSourcePath?: string,
  fallbackRunId?: string,
): SubagentReference | undefined {
  const isSubagentTool = Boolean(toolName && SUBAGENT_TOOL_REGEX.test(toolName))
  // Generic tools can legitimately return objects containing `sessionPath`,
  // `sessionFile`, or `targetFile`. Those fields are not evidence of delegation;
  // only a known subagent-like tool invocation may create a child-session link.
  if (!isSubagentTool) return undefined

  let rawFile = stringValue(item.sessionFile)
    ?? stringValue(item.sessionPath)
    ?? stringValue(item.subagentFile)
    ?? stringValue(item.targetFile)

  if (!rawFile && isObject(item.artifactPaths)) {
    rawFile = stringValue(item.artifactPaths.jsonlPath)
  }
  if (!rawFile && typeof item.jsonlPath === 'string') {
    rawFile = stringValue(item.jsonlPath)
  }
  if (!rawFile && isSubagentTool && stringValue(item.sessionId)) {
    rawFile = `subagent-artifacts/${item.sessionId}.jsonl`
  }

  if (!rawFile) {
    rawFile = extractTargetFileFromObject(item, isSubagentTool)
  }

  if (!rawFile) return undefined

  const normalizedFile = normalizeSessionRelativePath(rawFile, parentSourcePath)
  const token = encodeSessionToken(normalizedFile)

  const agentName = stringValue(item.agent)
    ?? stringValue(item.agentName)
    ?? stringValue(item.name)
    ?? stringValue(argsObj?.agent)
    ?? stringValue(argsObj?.agentName)
    ?? stringValue(argsObj?.name)
    ?? (toolName && isSubagentTool && toolName.toLowerCase() !== 'task' ? toolName : undefined)

  let task = stringValue(item.task)
  if (!task || task === '[prompt redacted]') {
    task = stringValue(argsObj?.task)
      ?? stringValue(argsObj?.prompt)
      ?? stringValue(argsObj?.instruction)
      ?? stringValue(argsObj?.query)
      ?? stringValue(item.sessionName)
  }

  const sessionName = stringValue(item.sessionName)
  const runId = stringValue(item.runId) ?? stringValue(item.id) ?? fallbackRunId

  return {
    targetFile: normalizedFile,
    token,
    ...(agentName !== undefined ? { agentName } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(runId !== undefined ? { runId } : {}),
  }
}

export function extractSubagentReferences(
  toolName: string,
  args?: unknown,
  resultContent?: unknown,
  details?: unknown,
  parentSourcePath?: string,
): SubagentReference[] {
  const isSubagentTool = SUBAGENT_TOOL_REGEX.test(toolName)
  const argsObj = parsePossibleJson(args)
  const resultObj = parsePossibleJson(resultContent)
  const detailsObj = parsePossibleJson(details)

  const results: SubagentReference[] = []
  const seenFiles = new Set<string>()

  const addReference = (ref?: SubagentReference) => {
    if (!ref || seenFiles.has(ref.targetFile)) return
    if (results.some((existing) => subagentReferencesAlias(existing, ref, parentSourcePath))) return
    seenFiles.add(ref.targetFile)
    results.push(ref)
  }

  // 1. Structured subagents from details (primary real Pi subagent output format)
  if (detailsObj) {
    const defaultRunId = stringValue(detailsObj.runId)

    // Check details.results (e.g. subagent execution array)
    if (Array.isArray(detailsObj.results)) {
      for (const item of detailsObj.results) {
        if (isObject(item)) {
          addReference(createReferenceFromItem(item, argsObj, toolName, parentSourcePath, defaultRunId))
        }
      }
    }

    // Check details.completions (e.g. workflow / multi-agent completions)
    if (Array.isArray(detailsObj.completions)) {
      for (const completion of detailsObj.completions) {
        if (isObject(completion) && Array.isArray(completion.results)) {
          for (const item of completion.results) {
            if (isObject(item)) {
              addReference(createReferenceFromItem(item, argsObj, toolName, parentSourcePath, defaultRunId))
            }
          }
        }
      }
    }

    // Check direct fields on details
    const directFromDetails = createReferenceFromItem(detailsObj, argsObj, toolName, parentSourcePath, defaultRunId)
    if (directFromDetails) {
      addReference(directFromDetails)
    }

    const workflowChildren = detailsObj.workflowChildren
    if (isSubagentTool && isObject(workflowChildren) && Array.isArray(workflowChildren.children)) {
      const parentToolCallId = stringValue(workflowChildren.parentToolCallId)
      const detailsToolCallId = stringValue(detailsObj.toolCallId)
      const workflowRunId = stringValue(workflowChildren.workflowRunId)
      const detailsRunId = stringValue(detailsObj.runId)
      const belongsToWorkflow = (!parentToolCallId || !detailsToolCallId || parentToolCallId === detailsToolCallId)
        && (!workflowRunId || !detailsRunId || workflowRunId === detailsRunId)
      if (belongsToWorkflow) {
        const relativeParentPath = parentSourcePath ? normalizeSessionRelativePath(parentSourcePath) : undefined
        for (const child of workflowChildren.children) {
          if (!isObject(child)) continue
          const runId = stringValue(child.runId)
          const agentName = stringValue(child.agent)
          if (!runId || !agentName) continue
          const sessionFile = workflowChildTranscriptPath(runId, agentName, undefined, relativeParentPath)
          if (!sessionFile) continue
          addReference(createReferenceFromItem({
            sessionFile,
            agent: agentName,
            sessionName: child.sessionName ?? child.childId,
            runId,
          }, argsObj, toolName, relativeParentPath, runId))
        }
      }
    }

    // Artifact files are alternate representations, not additional child runs.
    // Use them only when structured result records did not identify a Session.
    if (results.length === 0 && isObject(detailsObj.artifacts) && Array.isArray(detailsObj.artifacts.files)) {
      for (const fileItem of detailsObj.artifacts.files) {
        if (isObject(fileItem)) {
          addReference(createReferenceFromItem(fileItem, argsObj, toolName, parentSourcePath, defaultRunId))
        }
      }
    }
  }

  // 2. Structured or direct paths from resultObj or argsObj
  if (resultObj) {
    const ref = createReferenceFromItem(resultObj, argsObj, toolName, parentSourcePath)
    if (ref) addReference(ref)
  }

  if (argsObj) {
    const ref = createReferenceFromItem(argsObj, undefined, toolName, parentSourcePath)
    if (ref) addReference(ref)
  }

  // 3. Fallback: string pattern matching on resultContent or args
  if (!results.length) {
    let targetFile: string | undefined

    if (typeof resultContent === 'string') {
      targetFile = extractFilePathCandidate(resultContent, isSubagentTool)
    }
    if (!targetFile && typeof args === 'string') {
      targetFile = extractFilePathCandidate(args, isSubagentTool)
    }

    // If tool is explicitly a subagent tool and sessionId is given without extension
    if (!targetFile && (argsObj || resultObj) && isSubagentTool) {
      const rawId = stringValue(resultObj?.sessionId ?? argsObj?.sessionId)
      if (rawId && !rawId.includes('/')) {
        targetFile = `subagent-artifacts/${rawId}.jsonl`
      }
    }

    if (targetFile) {
      const normalized = normalizeSessionRelativePath(targetFile, parentSourcePath)
      const agentName = stringValue(argsObj?.agent)
        ?? stringValue(argsObj?.agentName)
        ?? stringValue(argsObj?.name)
        ?? stringValue(resultObj?.agent)
        ?? stringValue(resultObj?.agentName)
        ?? (isSubagentTool && toolName.toLowerCase() !== 'task' ? toolName : undefined)

      const task = stringValue(argsObj?.task)
        ?? stringValue(argsObj?.prompt)
        ?? stringValue(argsObj?.instruction)
        ?? stringValue(argsObj?.query)

      addReference({
        targetFile: normalized,
        token: encodeSessionToken(normalized),
        ...(agentName !== undefined ? { agentName } : {}),
        ...(task !== undefined ? { task } : {}),
      })
    }
  }

  return results
}

export function extractSubagentReference(
  toolName: string,
  args?: unknown,
  resultContent?: unknown,
  details?: unknown,
  parentSourcePath?: string,
): SubagentReference | undefined {
  const references = extractSubagentReferences(toolName, args, resultContent, details, parentSourcePath)
  return references[0]
}

/** pi-subagents transcript mirror: `<runId>_<safeAgent>_transcript.jsonl`. */
const PI_SUBAGENT_RUN_ID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const PI_SUBAGENT_RUN_ID_REGEX = new RegExp(`^${PI_SUBAGENT_RUN_ID_PATTERN}$`, 'i')
const SUBAGENT_TRANSCRIPT_REGEX = new RegExp(`^(${PI_SUBAGENT_RUN_ID_PATTERN})_(.+)_transcript\\.jsonl$`, 'i')

export function workflowChildTranscriptPath(
  runId: string,
  agentName: string,
  outputArtifactPath?: string,
  parentSourcePath?: string,
): string | undefined {
  if (!PI_SUBAGENT_RUN_ID_REGEX.test(runId) || !agentName.trim()) return undefined
  const safeAgentName = agentName.replace(/[^\w.-]/g, '_')
  const normalizedOutputPath = outputArtifactPath?.replace(/\\/g, '/').trim()
  const outputName = normalizedOutputPath?.split('/').at(-1)
  if (normalizedOutputPath?.includes('subagent-artifacts/')
    && outputName?.startsWith(`${runId}_${safeAgentName}_`)
    && outputName.endsWith('_output.md')) {
    return normalizeSessionRelativePath(
      normalizedOutputPath.replace(/_output\.md$/i, '_transcript.jsonl'),
      parentSourcePath,
    )
  }

  const normalizedParent = parentSourcePath ? normalizeSessionRelativePath(parentSourcePath) : ''
  const parentDirectory = normalizedParent.includes('/')
    ? normalizedParent.slice(0, normalizedParent.lastIndexOf('/'))
    : ''
  const prefix = parentDirectory ? `${parentDirectory}/` : ''
  return `${prefix}subagent-artifacts/${runId}_${safeAgentName}_transcript.jsonl`
}

/**
 * Session files a subagent reference may resolve to, most useful first.
 *
 * Two spellings appear in tool results: Pi reports the runnable session
 * (`<parent-session-dir>/<runId>/run-0/session.jsonl`), while pi-subagents
 * reports its transcript mirror
 * (`<project-dir>/subagent-artifacts/<runId>_<agent>_transcript.jsonl`). The
 * viewer prefers the runnable session and falls back to the mirror, which is
 * only readable inside the session root.
 *
 * Returns paths relative to the session root, deduplicated, in priority order:
 * runnable run sessions first, the transcript mirror last.
 */
export function subagentTargetCandidates(targetFile: string, parentSourcePath?: string): string[] {
  const clean = (value: string): string => value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const target = clean(targetFile)
  if (!target) return []

  const transcript = SUBAGENT_TRANSCRIPT_REGEX.exec(target.split('/').pop() ?? '')
  // A runnable run session renders as a full Pi session, so it is tried before
  // the transcript mirror, which is pi-subagents' own format.
  if (!transcript) return [target]
  const candidates: string[] = []

  const runId = transcript[1]
  const artifactDir = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : ''
  const projectDir = artifactDir.includes('subagent-artifacts')
    ? artifactDir.slice(0, artifactDir.lastIndexOf('subagent-artifacts')).replace(/\/+$/, '')
    : artifactDir

  const parentStem = parentSourcePath
    ? clean(parentSourcePath).split('/').pop()?.replace(/\.jsonl$/, '')
    : undefined

  const runSession = (base: string) => (base ? `${base}/${runId}/run-0/session.jsonl` : `${runId}/run-0/session.jsonl`)
  if (parentStem) candidates.push(runSession(projectDir ? `${projectDir}/${parentStem}` : parentStem))
  candidates.push(runSession(projectDir))
  candidates.push(target)

  return [...new Set(candidates.filter(Boolean))]
}

function isSubagentTranscriptMirror(targetFile: string): boolean {
  const segments = targetFile.replace(/\\/g, '/').split('/')
  return segments.includes('subagent-artifacts') && segments.at(-1)?.endsWith('_transcript.jsonl') === true
}

function isRunnableSubagentSession(targetFile: string, runId: string): boolean {
  const segments = targetFile.replace(/\\/g, '/').split('/')
  const runIndex = segments.lastIndexOf(runId)
  return runIndex >= 0 && segments.slice(runIndex + 1).join('/') === 'run-0/session.jsonl'
}

export function subagentReferencesAlias(
  existing: Pick<SubagentReference, 'targetFile' | 'runId'>,
  incoming: Pick<SubagentReference, 'targetFile' | 'runId'>,
  parentSourcePath?: string,
): boolean {
  if (existing.targetFile === incoming.targetFile) return true
  if (!existing.runId || existing.runId !== incoming.runId) return false
  if (isSubagentTranscriptMirror(existing.targetFile) && isRunnableSubagentSession(incoming.targetFile, incoming.runId)) {
    return subagentTargetCandidates(existing.targetFile, parentSourcePath).includes(incoming.targetFile)
  }
  if (isSubagentTranscriptMirror(incoming.targetFile) && isRunnableSubagentSession(existing.targetFile, existing.runId)) {
    return subagentTargetCandidates(incoming.targetFile, parentSourcePath).includes(existing.targetFile)
  }
  return false
}
