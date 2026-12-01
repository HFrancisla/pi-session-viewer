import { constants, promises as fs } from 'node:fs'
import type { Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { messageContentText, truncate } from '../core/format'
import {
  hasValidSessionReplayPayload,
  isValidSessionHeader,
  KNOWN_ENTRY_TYPES,
  readSessionEntryIdentity,
} from '../core/session-parser'
import { subagentTargetCandidates } from '../core/subagent-detector'
import type {
  ProjectSummary,
  SessionListItem,
  SessionListResponse,
} from '../core/types'
import { createLruCache } from '../core/lru-cache'
import { normalizePath } from '../core/path'
import { decodeSessionToken, encodeSessionToken } from '../core/session-token'
import { isObject } from '../core/value'
import { fileVersionKey, readSnapshotText } from './file-snapshot'

const SUBAGENT_DIRECTORY_NAMES = new Set(['subagent-artifacts', 'subagents'])
// Pi run IDs are UUIDs; target paths also use short hex and run-<number> IDs.
const RUN_IDENTIFIER = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{4,}|run-\d+)$/i
const RUN_DIRECTORY = /^run-\d+$/

function sessionPathSegments(relativePath: string): string[] {
  return relativePath.replace(/\\/g, '/').split('/').filter(Boolean)
}

function isSubagentPathSegment(segment: string): boolean {
  return SUBAGENT_DIRECTORY_NAMES.has(segment)
}

function hasSubagentPathSegment(segments: string[]): boolean {
  return segments.some(isSubagentPathSegment)
}

function isSessionCatalogSubtreeExcluded(relativePath: string): boolean {
  return hasSubagentPathSegment(sessionPathSegments(relativePath))
}

function isRunnableSubagentSession(segments: string[]): boolean {
  const runIdentifier = segments.at(-3)
  return Boolean(runIdentifier && RUN_IDENTIFIER.test(runIdentifier))
    && segments.at(-1) === 'session.jsonl'
    && RUN_DIRECTORY.test(segments.at(-2) ?? '')
}

function isSessionCatalogPathMember(relativePath: string): boolean {
  const segments = sessionPathSegments(relativePath)
  if (hasSubagentPathSegment(segments)) return false
  return !isRunnableSubagentSession(segments)
}

function isSessionCatalogMember(session: SessionListItem): boolean {
  // Pi permits arbitrary Session ids and uses parentSession for ordinary
  // fork/clone sessions. Neither is a valid subagent discriminator; only path
  // structures owned by the subagent workflow are excluded from the catalog.
  return isSessionCatalogPathMember(session.relativePath)
}

function projectName(cwd: string): string {
  if (!cwd || cwd === 'Unknown working directory') return 'Unknown Project'
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? cwd
}

/**
 * Disambiguates duplicate project directory basenames by prepending the minimum
 * number of parent directory segments required to make each label unique.
 */
export function disambiguateProjectNames(cwds: string[]): Map<string, string> {
  const result = new Map<string, string>()
  const parsed = cwds.map((cwd) => {
    const norm = normalizePath(cwd)
    const segments = norm.split('/').filter(Boolean)
    return { norm, segments }
  })

  for (const item of parsed) {
    if (!item.norm || item.norm === 'Unknown working directory') {
      result.set(item.norm, 'Unknown Project')
      continue
    }
    if (item.segments.length === 0) {
      result.set(item.norm, item.norm)
      continue
    }
    let depth = 1
    while (depth <= item.segments.length) {
      const candidate = item.segments.slice(-depth).join('/')
      const collision = parsed.some((other) => {
        if (other.norm === item.norm) return false
        const otherCandidate = other.segments.slice(-depth).join('/')
        return otherCandidate === candidate
      })
      if (!collision || depth === item.segments.length) {
        result.set(item.norm, candidate)
        break
      }
      depth += 1
    }
  }
  return result
}

export function buildProjectSummaries(sessions: SessionListItem[]): {
  projects: ProjectSummary[]
  projectNames: Map<string, string>
} {
  const map = new Map<string, { cwd: string; count: number; latestModifiedAt: string }>()
  for (const session of sessions) {
    const key = normalizePath(session.cwd) || 'Unknown working directory'
    const existing = map.get(key)
    if (!existing) {
      map.set(key, {
        cwd: session.cwd,
        count: 1,
        latestModifiedAt: session.modifiedAt,
      })
    } else {
      existing.count += 1
      if (session.modifiedAt.localeCompare(existing.latestModifiedAt) > 0) {
        existing.latestModifiedAt = session.modifiedAt
      }
    }
  }

  const distinctCwds = Array.from(map.values()).map((item) => item.cwd)
  const disambiguatedNames = disambiguateProjectNames(distinctCwds)

  const projects = Array.from(map.values())
    .map((item) => ({
      ...item,
      name: disambiguatedNames.get(normalizePath(item.cwd)) ?? projectName(item.cwd),
    }))
    .sort((a, b) => b.latestModifiedAt.localeCompare(a.latestModifiedAt) || normalizePath(a.cwd).localeCompare(normalizePath(b.cwd)))

  return { projects, projectNames: disambiguatedNames }
}

const SESSION_PREFIX_LIMIT = 256 * 1024
const SESSION_NAME_SCAN_CHUNK_BYTES = 64 * 1024

interface CatalogTitle {
  title: string
  named: boolean
}

interface CachedCatalogTitle extends CatalogTitle {
  sessionId: string
  dev: number
  ino: number
  size: number
}

export class SessionFileAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionFileAccessError'
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

async function resolveContainedSessionPath(rootRealPath: string, candidate: string): Promise<string> {
  let absolute: string
  try {
    absolute = await fs.realpath(candidate)
  } catch (error) {
    if (isMissingPathError(error)) throw new SessionFileAccessError('Requested session file was not found.')
    throw error
  }
  if (!isWithinRoot(rootRealPath, absolute)) {
    throw new SessionFileAccessError('Requested file is outside allowed directory.')
  }
  if (path.basename(absolute) === 'events.jsonl') {
    throw new SessionFileAccessError('Reading this session file is not permitted.')
  }
  return absolute
}

/**
 * Catalog rows survive a rescan as long as the file's identity is unchanged.
 * The scan is the most expensive thing the viewer does (every session's prefix is
 * parsed), and it runs inside the Pi process, so a refresh must not repeat it.
 */
const metadataCache = createLruCache<SessionListItem | null>({ maxEntries: 4096 })
const catalogTitleCache = createLruCache<CachedCatalogTitle>({ maxEntries: 4096 })

function isSessionCandidate(entry: import('node:fs').Dirent, name: string): boolean {
  return entry.isFile()
    && name.endsWith('.jsonl')
    && name !== 'events.jsonl'
}

async function walkSessionCandidates(root: string, warnings: string[]): Promise<string[]> {
  const files: string[] = []
  async function visit(directory: string): Promise<void> {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (directory === root) throw error
      const relative = path.relative(root, directory)
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`Failed to scan ${relative}: ${message}`)
      return
    }

    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (isSessionCatalogSubtreeExcluded(path.relative(root, absolute))) continue
        await visit(absolute)
      } else if (
        isSessionCandidate(entry, entry.name)
        && isSessionCatalogPathMember(path.relative(root, absolute))
      ) {
        files.push(absolute)
      }
    }
  }
  await visit(root)
  return files
}

async function readPrefixFromHandle(
  handle: FileHandle,
  size: number,
  limit = SESSION_PREFIX_LIMIT,
): Promise<string> {
  return readSnapshotText(handle, size, limit)
}

async function readCatalogTitle(
  handle: FileHandle,
  size: number,
  sourceName: string,
): Promise<CatalogTitle> {
  let leafFound = false
  let targetId: string | undefined
  let fallbackTitle: string | undefined
  let sawSessionInfo = false
  const trailingChunks: Buffer[] = []

  const inspectLine = (line: Buffer): string | undefined => {
    const couldBeSessionInfo = !sawSessionInfo && line.includes('session_info')
    const couldBeTarget = targetId !== undefined && line.includes(JSON.stringify(targetId))
    if (leafFound && !couldBeSessionInfo && !couldBeTarget) return undefined
    let raw: unknown
    try {
      raw = JSON.parse(line.toString('utf8'))
    } catch {
      return undefined
    }
    if (!isObject(raw)) return undefined
    const identity = readSessionEntryIdentity(raw)
    if (!identity) return undefined
    if (KNOWN_ENTRY_TYPES.has(identity.type) && !hasValidSessionReplayPayload(identity.type, raw)) return undefined

    if (!leafFound || identity.id === targetId) {
      leafFound = true
      targetId = identity.parentId ?? undefined
      if (identity.type === 'message'
        && isObject(raw.message)
        && raw.message.role === 'user') {
        fallbackTitle = truncate(messageContentText(raw.message.content))
      }
    }

    if (!sawSessionInfo && identity.type === 'session_info') {
      sawSessionInfo = true
      const name = typeof raw.name === 'string' ? raw.name.trim() : ''
      if (name) return name
    }
    return undefined
  }

  // Scan backwards so a named Session normally resolves from its tail. When the
  // latest name is empty or absent, keep following only the current leaf's
  // parent chain to find the same fallback user message as getSessionTitle(),
  // without retaining or fully parsing every large tool/result record.
  let end = size
  while (end > 0) {
    const start = Math.max(0, end - SESSION_NAME_SCAN_CHUNK_BYTES)
    const length = end - start
    const chunk = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(chunk, offset, length - offset, start + offset)
      if (bytesRead === 0) throw new Error('Session file changed while it was being read.')
      offset += bytesRead
    }

    let lineEnd = chunk.length
    for (let index = chunk.length - 1; index >= 0; index -= 1) {
      if (chunk[index] !== 0x0a) continue
      const prefix = chunk.subarray(index + 1, lineEnd)
      const line = trailingChunks.length === 0
        ? prefix
        : Buffer.concat([prefix, ...trailingChunks.slice().reverse()])
      const title = inspectLine(line)
      if (title !== undefined) return { title, named: true }
      trailingChunks.length = 0
      lineEnd = index
    }
    if (lineEnd > 0) trailingChunks.push(chunk.subarray(0, lineEnd))
    end = start
  }
  if (trailingChunks.length > 0) {
    const title = inspectLine(Buffer.concat(trailingChunks.slice().reverse()))
    if (title !== undefined) return { title, named: true }
  }
  return { title: fallbackTitle ?? sourceName, named: false }
}

async function appendedRangeMayContainSessionInfo(
  handle: FileHandle,
  start: number,
  size: number,
): Promise<boolean> {
  const marker = Buffer.from('session_info')
  const overlap = marker.length - 1
  let position = Math.max(0, start - overlap)
  let carry = Buffer.alloc(0)

  while (position < size) {
    const length = Math.min(SESSION_NAME_SCAN_CHUNK_BYTES, size - position)
    const chunk = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(chunk, offset, length - offset, position + offset)
      if (bytesRead === 0) throw new Error('Session file changed while it was being read.')
      offset += bytesRead
    }
    const searchable = carry.length === 0 ? chunk : Buffer.concat([carry, chunk])
    if (searchable.includes(marker)) return true
    carry = searchable.subarray(Math.max(0, searchable.length - overlap))
    position += length
  }
  return false
}

async function sessionMetadata(root: string, filePath: string): Promise<SessionListItem | null> {
  const relative = path.relative(root, filePath)
  let opened: OpenSessionFile
  try {
    opened = await openResolvedSessionFile(await resolveAllowedSessionPathFromRoot(root, relative))
  } catch (error) {
    if (error instanceof SessionFileAccessError) return null
    throw error
  }
  try {
    const fileVersion = fileVersionKey(opened.stat)
    const cacheKey = [root, opened.absolute, fileVersion].join('\u0000')
    const cached = metadataCache.get(cacheKey)
    if (cached !== undefined) return cached

    const item = await readSessionMetadata(root, opened.absolute, opened.handle, opened.stat, fileVersion)
    metadataCache.set(cacheKey, item)
    return item
  } finally {
    await opened.handle.close()
  }
}

async function readSessionMetadata(
  root: string,
  filePath: string,
  handle: FileHandle,
  stat: import('node:fs').Stats,
  fileVersion: string,
): Promise<SessionListItem | null> {
  const prefix = await readPrefixFromHandle(handle, stat.size)
  const firstLine = prefix.split(/\r?\n/, 1)[0]
  if (firstLine === undefined) return null
  try {
    const header = JSON.parse(firstLine) as unknown
    if (!isValidSessionHeader(header)) return null
    const relativePath = path.relative(root, filePath)
    const item: SessionListItem = {
      token: encodeSessionToken(relativePath),
      id: header.id,
      title: '',
      cwd: header.cwd,
      timestamp: header.timestamp,
      modifiedAt: stat.mtime.toISOString(),
      fileVersion,
      relativePath,
      ...(header.parentSession !== undefined ? { parentSession: header.parentSession } : {}),
    }
    if (!isSessionCatalogMember(item)) return null
    const previousTitle = catalogTitleCache.get(filePath)
    const canReuseNamedTitle = previousTitle?.named === true
      && previousTitle.sessionId === header.id
      && previousTitle.dev === stat.dev
      && previousTitle.ino === stat.ino
      && stat.size > previousTitle.size
      && !await appendedRangeMayContainSessionInfo(handle, previousTitle.size, stat.size)
    const catalogTitle = canReuseNamedTitle
      ? { title: previousTitle.title, named: true }
      : await readCatalogTitle(handle, stat.size, path.basename(filePath))
    catalogTitleCache.set(filePath, {
      ...catalogTitle,
      sessionId: header.id,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
    })
    return { ...item, title: catalogTitle.title }
  } catch {
    return null
  }
}

export async function discoverSessionCatalog(root: string, currentCwd?: string): Promise<SessionListResponse> {
  const warnings: string[] = []
  try {
    const rootRealPath = await fs.realpath(root)
    const files = await walkSessionCandidates(rootRealPath, warnings)
    const sessions: SessionListItem[] = []
    for (let index = 0; index < files.length; index += 32) {
      const batch = await Promise.all(files.slice(index, index + 32).map(async (filePath) => {
        try {
          return await sessionMetadata(rootRealPath, filePath)
        } catch {
          warnings.push(`Failed to read ${path.relative(rootRealPath, filePath)}`)
          return null
        }
      }))
      sessions.push(...batch.filter((item): item is SessionListItem => item !== null))
      // The scan runs inside the Pi process: yield between batches so the TUI's
      // event loop keeps breathing while a large session directory is walked.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    sessions.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.relativePath.localeCompare(b.relativePath))

    const { projects, projectNames } = buildProjectSummaries(sessions)
    const catalogSessions = sessions.map((session) => ({
      ...session,
      projectName: projectNames.get(normalizePath(session.cwd)) ?? projectName(session.cwd),
    }))

    let initialSessionToken: string | undefined
    if (currentCwd) {
      const normTarget = normalizePath(currentCwd)
      const matched = sessions.find((s) => normalizePath(s.cwd) === normTarget)
      initialSessionToken = matched?.token ?? sessions[0]?.token
    } else {
      initialSessionToken = sessions[0]?.token
    }

    return {
      root: rootRealPath,
      ...(currentCwd !== undefined ? { currentCwd } : {}),
      projects,
      sessions: catalogSessions,
      ...(initialSessionToken !== undefined ? { initialSessionToken } : {}),
      warnings,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      root,
      ...(currentCwd !== undefined ? { currentCwd } : {}),
      projects: [],
      sessions: [],
      warnings: [`Failed to scan Pi session directory: ${message}`],
    }
  }
}

export interface ResolvedSessionFile {
  /** Canonical session root captured when the request path was resolved. */
  root: string
  absolute: string
  relative: string
}

export interface OpenSessionFile extends ResolvedSessionFile {
  handle: FileHandle
  stat: Stats
}

async function resolveAllowedSessionPathFromRoot(rootRealPath: string, relative: string): Promise<ResolvedSessionFile> {
  if (!relative || !relative.endsWith('.jsonl') || path.isAbsolute(relative)) {
    throw new SessionFileAccessError('Invalid session file identifier.')
  }
  const candidate = path.resolve(rootRealPath, relative)
  if (!isWithinRoot(rootRealPath, candidate)) {
    throw new SessionFileAccessError('Requested file is outside allowed directory.')
  }
  // Sidecar event logs are not session files. Subagent transcripts are readable
  // because pi-subagents exposes them as navigation targets; the catalog still
  // hides those nested files from the top-level session list.
  const absolute = await resolveContainedSessionPath(rootRealPath, candidate)
  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(absolute)
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new SessionFileAccessError('Requested session file was not found.')
    }
    throw error
  }
  if (!stat.isFile()) throw new SessionFileAccessError('Requested session file is invalid.')
  return { root: rootRealPath, absolute, relative: path.relative(rootRealPath, absolute) }
}

async function resolveAllowedSessionPath(root: string, relative: string): Promise<ResolvedSessionFile> {
  return resolveAllowedSessionPathFromRoot(await fs.realpath(root), relative)
}

/**
 * Opens an already-resolved session and proves the opened inode is still the
 * root-contained path after the open. This closes the resolve/check/open race:
 * later path replacement cannot redirect the already-open file handle.
 */
export async function openResolvedSessionFile(resolved: ResolvedSessionFile): Promise<OpenSessionFile> {
  const rootRealPath = resolved.root
  const candidate = path.resolve(rootRealPath, resolved.relative)
  if (!isWithinRoot(rootRealPath, candidate)) {
    throw new SessionFileAccessError('Requested file is outside allowed directory.')
  }

  const absolute = await resolveContainedSessionPath(rootRealPath, candidate)

  const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new SessionFileAccessError('Requested session file is invalid.')

    let verifiedAbsolute: string
    if (process.platform === 'linux') {
      // `/proc/self/fd/<fd>` resolves the object already opened by this process,
      // so the containment proof cannot be raced by swapping the request path.
      try {
        verifiedAbsolute = await fs.realpath(`/proc/self/fd/${handle.fd}`)
      } catch {
        throw new SessionFileAccessError('Unable to verify the opened session file.')
      }
      if (!isWithinRoot(rootRealPath, verifiedAbsolute) || path.basename(verifiedAbsolute) === 'events.jsonl') {
        throw new SessionFileAccessError('Requested file is outside allowed directory.')
      }
    } else {
      // Node exposes no portable openat/openat2 equivalent. O_NOFOLLOW protects
      // the final component; elsewhere also require the post-open path to remain
      // inside the pinned root and to identify the same inode as the handle.
      verifiedAbsolute = await resolveContainedSessionPath(rootRealPath, candidate)
      let verifiedStat: Stats
      try {
        verifiedStat = await fs.stat(verifiedAbsolute)
      } catch (error) {
        if (isMissingPathError(error)) {
          throw new SessionFileAccessError('Requested session file changed while it was being opened.')
        }
        throw error
      }
      if (verifiedStat.dev !== stat.dev || verifiedStat.ino !== stat.ino) {
        throw new SessionFileAccessError('Requested session file changed while it was being opened.')
      }
    }
    return {
      root: rootRealPath,
      absolute: verifiedAbsolute,
      relative: path.relative(rootRealPath, verifiedAbsolute),
      handle,
      stat,
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function resolveAllowedSessionFile(root: string, token: string): Promise<ResolvedSessionFile> {
  const relative = decodeSessionToken(token)
  return resolveAllowedSessionPath(root, relative)
}

export type ResolveSessionTargetResult =
  | ({ kind: 'resolved'; token: string } & ResolvedSessionFile)
  | { kind: 'transcript-only' }
  | { kind: 'not-found' }

export async function resolveSessionTarget(
  root: string,
  targetFile: string,
  parentRelative?: string,
): Promise<ResolveSessionTargetResult> {
  const rootRealPath = await fs.realpath(root)
  const rootName = path.basename(path.resolve(root)).replace(/\\/g, '/')
  const parent = parentRelative?.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const rootPrefix = `${rootName}/`
  const candidates = [...new Set(subagentTargetCandidates(targetFile, parentRelative).flatMap((candidate) => {
    // /session-viewer serves ctx.sessionManager.getSessionDir(), which is already
    // the current project's session directory. Absolute child-session paths are
    // normalized relative to ~/.pi/agent/sessions and can therefore still carry
    // the project-directory prefix. If the parent is already root-relative,
    // retain the exact spelling first and then try the equivalent root-relative
    // fallback when that exact path does not exist.
    if (parent && !parent.startsWith(rootPrefix) && candidate.startsWith(rootPrefix)) {
      return [candidate, candidate.slice(rootPrefix.length)]
    }
    return [candidate]
  }))]
  let sawTranscriptOnly = false

  for (const candidate of candidates) {
    let resolved: ResolvedSessionFile
    try {
      resolved = await resolveAllowedSessionPathFromRoot(rootRealPath, candidate)
    } catch (error) {
      if (!(error instanceof SessionFileAccessError)) throw error
      continue
    }

    let opened: OpenSessionFile | undefined
    try {
      opened = await openResolvedSessionFile(resolved)
      const prefix = await readPrefixFromHandle(opened.handle, opened.stat.size, 4096)
      const firstLine = prefix.split(/\r?\n/, 1)[0]
      if (firstLine === undefined) continue
      const header = JSON.parse(firstLine)
      if (isValidSessionHeader(header)) {
        return {
          kind: 'resolved',
          root: opened.root,
          absolute: opened.absolute,
          relative: opened.relative,
          token: encodeSessionToken(opened.relative),
        }
      }
      sawTranscriptOnly = true
    } catch {
      sawTranscriptOnly = true
    } finally {
      await opened?.handle.close()
    }
  }

  if (sawTranscriptOnly) {
    return { kind: 'transcript-only' }
  }
  return { kind: 'not-found' }
}
