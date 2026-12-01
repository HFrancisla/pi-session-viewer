import type { SystemMessage, Usage } from '@earendil-works/pi-ai'
// Shared domain types for the parser, server, and web application.
export type RawObject = Record<string, unknown>
export const SUPPORTED_SESSION_VERSION = 3 as const

export interface ParseWarning {
  code:
    | 'invalid-json'
    | 'invalid-header'
    | 'invalid-entry'
    | 'duplicate-id'
    | 'missing-parent'
    | 'cycle'
    | 'unknown-type'
  message: string
  line?: number
}

export interface SessionHeader extends RawObject {
  type: 'session'
  version: typeof SUPPORTED_SESSION_VERSION
  id: string
  timestamp: string
  cwd: string
  parentSession?: string
}

export interface ParsedEntry {
  id: string
  parentId: string | null
  type: string
  timestamp: string
  line: number
  raw: RawObject
}

export interface BranchOption {
  leafId: string
  label: string
  labelSource: 'generated' | 'recorded'
  timestamp: string
  isCurrent: boolean
}

export type EventKind = 'system-prompt' | 'tool-definitions' | 'user' | 'assistant' | 'thinking' | 'tool-call' | 'tool-result' | 'system'

export interface ToolSourceInfo {
  path?: string
  source?: string
  scope?: string
  origin?: string
  baseDir?: string
}

export interface ToolDeclarationWithSource {
  name: string
  description?: string
  parameters?: unknown
  constrainedSampling?: unknown
  /** 实际请求中观测到的 Provider 级工具声明。 */
  request?: RawObject
  sourceInfo?: ToolSourceInfo
}

export interface ObservedSystemInstruction {
  role: 'system' | 'developer'
  text: string
}

export interface ObservedToolDeclaration {
  name: string
  description?: string
  parameters?: unknown
  request: RawObject
}

export type ObservationField<T> =
  | { kind: 'native' }
  | { kind: 'value'; value: T }
  | { kind: 'reference'; entryId: string }
  | { kind: 'unknown' }

export interface SupplementalObservation {
  schemaVersion: 2
  piVersion?: string
  anchorEntryId: string
  assistantEntryId: string
  system: ObservationField<ObservedSystemInstruction[]>
  tools: ObservationField<ObservedToolDeclaration[]>
  toolSources?: Array<{ name: string; sourceInfo: ToolSourceInfo | null }>
}

export type EffectiveStateSource = 'observation' | 'native-observation' | 'native-fallback'

export type PromptCompositionPart =
  | {
      kind: 'section'
      name: string
      content: string
      text: string
      role: ObservedSystemInstruction['role']
      instructionIndex: number
    }
  | {
      kind: 'instruction'
      text: string
      role: ObservedSystemInstruction['role']
      instructionIndex: number
    }

export interface EffectivePromptSnapshot {
  text: string
  instructions: ObservedSystemInstruction[]
  composition: PromptCompositionPart[]
  source: EffectiveStateSource
  evidenceEntryId?: string
}

export interface EffectiveToolSnapshot {
  tools: ToolDeclarationWithSource[]
  source: EffectiveStateSource
  evidenceEntryId?: string
}

export interface EffectiveDisplayState {
  prompt?: EffectivePromptSnapshot
  tools?: EffectiveToolSnapshot
  previousPrompt?: EffectivePromptSnapshot
  previousTools?: EffectiveToolSnapshot
}

export interface PersistedSystemState {
  entryId: string
  message: SystemMessage
  previous?: { entryId: string; message: SystemMessage }
}

export interface SubagentReference {
  targetFile: string
  token: string
  agentName?: string
  task?: string
  sessionName?: string
  runId?: string
}

/**
 * Why an entry contributes nothing to Pi's persisted model-context projection.
 *
 * - `omitted`: a `context_edit` removed it from the context (the raw history keeps
 *   it, which is exactly why the viewer has to say so).
 * - `not-in-context`: it produces no message for another reason, such as sitting
 *   before a compaction boundary.
 */
type ContextExclusionState = 'omitted' | 'not-in-context'

export interface ContextExclusion {
  state: ContextExclusionState
  /** The `context_edit` entry responsible, when the state is `omitted`. */
  editId?: string
}

/** The link between a `context_edit` entry and its single target entry. */
interface ContextEditLink {
  /** Entry this edit points at. */
  targetEntryId: string
  /** False when the target is not part of the shown branch. */
  targetOnBranch: boolean
}

/**
 * Pi's persisted model-context projection for one branch, as computed by
 * `buildSessionProjection`. This is not the final Provider request. Absent (not
 * empty) when Pi is unavailable, so the UI can tell "nothing was excluded"
 * apart from "we could not look".
 */
export interface ContextProjection {
  leafId: string | null
  /** Model-visible message count on this branch. */
  messageCount: number
  /** Number of projected entries on this branch. */
  contextEntryCount: number
  /** Context-producing raw entry ids that contribute no projected message. */
  excluded: Record<string, ContextExclusion>
  /** Pi version that produced the projection. */
  piVersion?: string
}

export interface TimelineEvent {
  id: string
  entryId: string
  kind: EventKind
  title: string
  summary: string
  content: string
  timestamp?: string
  durationMs?: number
  /** Native Pi/provider usage attached to the whole persisted message/entry. */
  usage?: Usage
  gapMs?: number
  toolCallId?: string
  toolName?: string
  persistedState?: PersistedSystemState
  observation?: SupplementalObservation
  effectiveState?: EffectiveDisplayState
  toolSources?: ReadonlyMap<string, ToolSourceInfo>
  toolDefinitions?: ToolDeclarationWithSource[]
  toolDefinition?: ToolDeclarationWithSource
  isError?: boolean
  pairedEventId?: string
  targetEntryId?: string
  model?: { provider?: string; id?: string }
  subagent?: SubagentReference
  subagents?: SubagentReference[]
  /** Set when this entry is not part of the model's context on the shown branch. */
  contextExclusion?: ContextExclusion
  /** Set on `context_edit` entries: the single entry targeted by the edit. */
  contextEdit?: ContextEditLink
  raw: unknown
}

export interface TimelineTurn {
  id: string
  index: number
  label: string
  events: TimelineEvent[]
  startedAt?: string
  endedAt?: string
  /** Events in this turn that the model never saw. */
  contextExcludedCount?: number
}

export interface SessionStats {
  entryCount: number
  turnCount: number
  startedAt?: string
  endedAt?: string
  elapsedMs?: number
}

export interface ParsedSession {
  sourceName: string
  header: SessionHeader | null
  entries: ParsedEntry[]
  warnings: ParseWarning[]
  branches: BranchOption[]
  currentLeafId: string | null
}

export interface SessionView {
  branchEntries: ParsedEntry[]
  turns: TimelineTurn[]
  events: TimelineEvent[]
  stats: SessionStats
}

export interface ProjectSummary {
  cwd: string
  name: string
  count: number
  latestModifiedAt: string
}

export interface SessionListItem {
  token: string
  id: string
  title: string
  cwd: string
  projectName?: string
  timestamp?: string
  modifiedAt: string
  fileVersion: string
  relativePath: string
  parentSession?: string
}

export interface SessionListResponse {
  root: string
  currentCwd?: string
  projects: ProjectSummary[]
  sessions: SessionListItem[]
  initialSessionToken?: string
  warnings: string[]
}

export interface SessionFileResponse {
  token: string
  relativePath: string
  modifiedAt: string
  fileVersion: string
  content: string
  /**
   * Per-branch context projections keyed by leaf id. Omitted when Pi's projection
   * API is unavailable to the server.
   */
  contextProjections?: Record<string, ContextProjection>
}
