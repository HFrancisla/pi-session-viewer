import { allEventKinds, defaultEventKinds } from '../core/event-kinds'
import { normalizePath } from '../core/path'
import { getSessionTitle } from '../core/session-parser'
import { buildSessionView, primaryEventForEntry } from '../core/session-view'
import { ownRecordValue } from '../core/value'
import type {
  ContextProjection,
  EventKind,
  ParsedSession,
  ProjectSummary,
  SessionFileResponse,
  SessionListItem,
  SessionListResponse,
  SessionView,
  SubagentReference,
  TimelineEvent,
  TimelineTurn,
} from '../core/types'
import { estimateCachedSessionBytes, sessionCacheKey, type CachedSession, type SessionCache } from './session-cache'

interface ImportedSessionSource<FileHandle = unknown> {
  name: string
  file: FileHandle
}

interface SessionViewAnchor {
  eventId: string
  offset: number
}

interface SessionViewViewport {
  scrollTop: number
  anchor: SessionViewAnchor | null
}

type SessionViewSource<FileHandle = unknown> =
  | { kind: 'server'; token: string; fileVersion: string }
  | { kind: 'file'; imported: ImportedSessionSource<FileHandle> }

interface ActiveSessionView<FileHandle = unknown> {
  token: string | null
  metadata: SessionListItem | null
  source: SessionViewSource<FileHandle>
  parsed: ParsedSession
  contextProjections: Record<string, ContextProjection> | null
}

interface SessionViewRestoreIntent {
  eventId: string | null
  scrollTop?: number
  anchor?: SessionViewAnchor
  revealEventKind?: boolean
  key: number
}

type SessionViewError =
  | { code: 'missing-token' }
  | { code: 'invalid-session' }
  | { code: 'subagent-transcript-only' }
  | { code: 'operation-failed'; message?: string }

interface SessionNavigationFrame<FileHandle = unknown> {
  token: string | null
  metadata: SessionListItem | null
  source: SessionViewSource<FileHandle>
  selectedLeafId: string | null
  selectedEventId: string | null
  scrollTop: number
  timelineAnchor: SessionViewAnchor | null
}

interface SessionCatalogState {
  projects: ProjectSummary[]
  sessions: SessionListItem[]
  root: string
  currentCwd: string | null
  scopeMode: 'current' | 'all'
  selectedProjectCwd: string | null
  loading: boolean
  warnings: string[]
}

interface SessionViewSnapshot<FileHandle = unknown> {
  active: ActiveSessionView<FileHandle> | null
  view: SessionView | null
  contextProjection: ContextProjection | undefined
  selectedLeafId: string | null
  selectedEventId: string | null
  enabledKinds: ReadonlySet<EventKind>
  loading: boolean
  loadError: SessionViewError | null
  actionError: SessionViewError | null
  navigation: readonly SessionNavigationFrame<FileHandle>[]
  restoreIntent: SessionViewRestoreIntent | null
  visibleTurns: TimelineTurn[]
  selectedEvent: TimelineEvent | null
  sessionTitle: string | null
  catalog: SessionCatalogState
  fullJsonlPath: string
}

type SessionViewIntent<FileHandle = unknown> =
  | { type: 'load-catalog'; autoOpen?: boolean }
  | { type: 'set-scope-mode'; mode: 'current' | 'all' }
  | { type: 'set-project-filter'; cwd: string | null }
  | { type: 'open'; session: SessionListItem }
  | { type: 'import'; source: ImportedSessionSource<FileHandle> }
  | { type: 'refresh'; viewport?: SessionViewViewport | null }
  | { type: 'open-subagent'; reference: SubagentReference; sourceEventId?: string; viewport?: SessionViewViewport | null }
  | { type: 'return-to-parent'; targetIndex?: number; viewport?: SessionViewViewport | null }
  | { type: 'select-event'; eventId: string }
  | { type: 'jump-to-event'; eventId: string }
  | { type: 'jump-to-entry'; entryId: string }
  | { type: 'select-branch'; leafId: string }
  | { type: 'toggle-event-kind'; kind: EventKind }
  | { type: 'toggle-all-event-kinds' }
  | { type: 'ensure-event-kind'; kind: EventKind }
  | { type: 'acknowledge-timeline-restore'; key: number }
  | { type: 'dismiss-action-error' }
  | { type: 'dismiss-load-error' }

interface SessionViewControllerDependencies<FileHandle = unknown> {
  readServerSession(token: string, signal?: AbortSignal): Promise<SessionFileResponse>
  resolveSubagent(targetFile: string, parentRelative?: string, signal?: AbortSignal): Promise<SessionFileResponse>
  readImportedFile(source: ImportedSessionSource<FileHandle>): Promise<string>
  refreshCatalog(): Promise<SessionListResponse | null>
  cache: SessionCache
  parseSession(content: string, sourceName: string): ParsedSession
  buildView?(parsed: ParsedSession, leafId?: string | null, projection?: ContextProjection): SessionView
  initialCwd?: string | null
  initialCatalogLoading?: boolean
}

export interface SessionViewController<FileHandle = unknown> {
  getSnapshot(): SessionViewSnapshot<FileHandle>
  subscribe(listener: () => void): () => void
  dispatch(intent: SessionViewIntent<FileHandle>): Promise<void>
}

type SessionParser = SessionViewControllerDependencies<unknown>['parseSession']

interface RememberedSessionView {
  selectedLeafId: string | null
  selectedEventId: string | null
  viewport: SessionViewViewport
}

function failed(error?: unknown): SessionViewError {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : undefined
  return message ? { code: 'operation-failed', message } : { code: 'operation-failed' }
}

function parsedIsSession(parsed: ParsedSession): boolean {
  return parsed.header?.type === 'session'
}

function requirePiSession(parsed: ParsedSession): ParsedSession {
  if (!parsedIsSession(parsed)) throw { code: 'invalid-session' } satisfies SessionViewError
  return parsed
}

function parsePiSession(parseSession: SessionParser, content: string, sourceName: string): ParsedSession {
  return requirePiSession(parseSession(content, sourceName))
}

function enableEventKind(enabledKinds: ReadonlySet<EventKind>, kind: EventKind): ReadonlySet<EventKind> {
  if (enabledKinds.has(kind)) return enabledKinds
  const next = new Set(enabledKinds)
  next.add(kind)
  return next
}

function initialSessionForCatalog(
  payload: SessionListResponse,
  preferredCwd: string | null,
): SessionListItem | undefined {
  if (preferredCwd) {
    const normalizedCwd = normalizePath(preferredCwd)
    const matching = payload.sessions.find((session) => normalizePath(session.cwd) === normalizedCwd)
    if (matching) return matching
  }
  return payload.initialSessionToken
    ? payload.sessions.find((session) => session.token === payload.initialSessionToken) ?? payload.sessions[0]
    : payload.sessions[0]
}

function activeView(
  parsed: ParsedSession,
  contextProjections: Record<string, ContextProjection> | null,
  leafId: string | null,
  buildView: (parsed: ParsedSession, leafId?: string | null, projection?: ContextProjection) => SessionView,
): { leafId: string | null; view: SessionView; projection: ContextProjection | undefined } {
  const selectedLeafId = leafId && parsed.branches.some((branch) => branch.leafId === leafId)
    ? leafId
    : parsed.currentLeafId
  const projection = selectedLeafId ? ownRecordValue(contextProjections, selectedLeafId) : undefined
  return {
    leafId: selectedLeafId,
    view: buildView(parsed, selectedLeafId, projection),
    projection,
  }
}

function selectedEventFor(
  view: SessionView,
  requestedEventId: string | null,
  enabledKinds: ReadonlySet<EventKind>,
): string | null {
  return requestedEventId && view.events.some((event) => event.id === requestedEventId)
    ? requestedEventId
    : view.events.find((event) => enabledKinds.has(event.kind))?.id ?? view.events[0]?.id ?? null
}

function reconcile(
  parsed: ParsedSession,
  projections: Record<string, ContextProjection> | null,
  requestedLeafId: string | null,
  requestedEventId: string | null,
  enabledKinds: ReadonlySet<EventKind>,
  buildView: (parsed: ParsedSession, leafId?: string | null, projection?: ContextProjection) => SessionView,
) {
  const selected = activeView(parsed, projections, requestedLeafId, buildView)
  return {
    selectedLeafId: selected.leafId,
    view: selected.view,
    contextProjection: selected.projection,
    selectedEventId: selectedEventFor(selected.view, requestedEventId, enabledKinds),
  }
}

function cachedSession<FileHandle>(
  token: string,
  fileVersion: string,
  cached: CachedSession,
  metadata: SessionListItem,
): ActiveSessionView<FileHandle> {
  return {
    token,
    metadata,
    source: { kind: 'server', token, fileVersion },
    parsed: cached.parsed,
    contextProjections: cached.contextProjections,
  }
}

function rememberSession(
  cache: SessionCache,
  token: string,
  fileVersion: string,
  modifiedAt: string,
  sourceTextLength: number,
  parsed: ParsedSession,
  contextProjections: Record<string, ContextProjection> | null,
): void {
  cache.remember({
    token,
    modifiedAt,
    fileVersion,
    estimatedBytes: estimateCachedSessionBytes(sourceTextLength, parsed, contextProjections),
    parsed,
    contextProjections,
  })
}

function computeFullJsonlPath<FileHandle>(
  active: ActiveSessionView<FileHandle> | null,
  sessionRoot: string,
): string {
  if (!active) return ''
  // 浏览器 File 对象不会提供可信的来源绝对路径，不能把本地导入文件名
  // 与无关的服务端会话根目录拼成一个虚假的“完整路径”。
  if (active.source.kind === 'file') return ''
  const rel = normalizePath(active.metadata?.relativePath || active.parsed.sourceName || '')
  if (!rel) return ''
  if (rel.startsWith('/') || /^[A-Za-z]:\//u.test(rel) || !sessionRoot) return rel
  const cleanRoot = normalizePath(sessionRoot).replace(/\/+$/, '')
  const cleanRel = rel.replace(/^\/+/, '')
  return `${cleanRoot}/${cleanRel}`
}

function deriveSnapshot<FileHandle>(
  base: Omit<
    SessionViewSnapshot<FileHandle>,
    'visibleTurns' | 'selectedEvent' | 'sessionTitle' | 'fullJsonlPath'
  >,
  previous?: SessionViewSnapshot<FileHandle>,
): SessionViewSnapshot<FileHandle> {
  const selectedEvent = previous?.view === base.view && previous.selectedEventId === base.selectedEventId
    ? previous.selectedEvent
    : base.view && base.selectedEventId
      ? base.view.events.find((event) => event.id === base.selectedEventId) ?? null
      : null
  const visibleTurns: TimelineTurn[] = previous?.view === base.view && previous.enabledKinds === base.enabledKinds
    ? previous.visibleTurns
    : base.view
      ? base.view.turns
          .map((turn) => ({ ...turn, events: turn.events.filter((event) => base.enabledKinds.has(event.kind)) }))
          .filter((turn) => turn.events.length > 0)
      : []
  const sessionTitle = previous && previous.active?.parsed === base.active?.parsed
    ? previous.sessionTitle
    : base.active ? getSessionTitle(base.active.parsed) : null
  const fullJsonlPath = previous?.active === base.active && previous.catalog.root === base.catalog.root
    ? previous.fullJsonlPath
    : computeFullJsonlPath(base.active, base.catalog.root)

  return {
    ...base,
    visibleTurns,
    selectedEvent,
    sessionTitle,
    fullJsonlPath,
  }
}

export function createSessionViewController<FileHandle = unknown>(
  dependencies: SessionViewControllerDependencies<FileHandle>,
): SessionViewController<FileHandle> {
  const buildView = dependencies.buildView ?? buildSessionView
  let snapshot: SessionViewSnapshot<FileHandle> = deriveSnapshot({
    active: null,
    view: null,
    contextProjection: undefined,
    selectedLeafId: null,
    selectedEventId: null,
    enabledKinds: new Set(defaultEventKinds),
    loading: false,
    loadError: null,
    actionError: null,
    navigation: [],
    restoreIntent: null,
    catalog: {
      projects: [],
      sessions: [],
      root: '',
      currentCwd: dependencies.initialCwd ?? null,
      scopeMode: 'current',
      selectedProjectCwd: null,
      loading: dependencies.initialCatalogLoading ?? false,
      warnings: [],
    },
  })
  let latestSessionChange = 0
  let latestCatalogLoad = 0
  let restoreKey = 0
  let activeSessionRequest: AbortController | null = null
  const listeners = new Set<() => void>()
  const rememberedViewports = new Map<string, RememberedSessionView>()

  const publish = (
    next: Omit<
      SessionViewSnapshot<FileHandle>,
      'visibleTurns' | 'selectedEvent' | 'sessionTitle' | 'fullJsonlPath'
    >,
  ) => {
    snapshot = deriveSnapshot(next, snapshot)
    for (const listener of listeners) listener()
  }

  const update = (changes: Partial<SessionViewSnapshot<FileHandle>>) => {
    publish({ ...snapshot, ...changes })
  }

  const beginSessionChange = (): number => {
    activeSessionRequest?.abort()
    activeSessionRequest = null
    const sequence = ++latestSessionChange
    update({ loading: true, loadError: null, actionError: null })
    return sequence
  }

  const isLatest = (sequence: number) => sequence === latestSessionChange

  const runSessionRequest = async <T>(
    sequence: number,
    request: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (!isLatest(sequence)) throw new DOMException('Session request superseded.', 'AbortError')
    const controller = new AbortController()
    activeSessionRequest = controller
    try {
      return await request(controller.signal)
    } finally {
      if (activeSessionRequest === controller) activeSessionRequest = null
    }
  }

  const beginCatalogLoad = (): number => {
    const sequence = ++latestCatalogLoad
    update({ catalog: { ...snapshot.catalog, loading: true } })
    return sequence
  }

  const applyLatestCatalog = (
    sequence: number,
    payload: SessionListResponse | null,
    error?: unknown,
  ): boolean => {
    if (sequence !== latestCatalogLoad) return false
    applyCatalog(payload, error)
    return true
  }

  const makeRestore = (
    eventId: string | null,
    scrollTop?: number,
    anchor?: SessionViewAnchor | null,
    revealEventKind = false,
  ): SessionViewRestoreIntent => ({
    eventId,
    ...(scrollTop !== undefined ? { scrollTop } : {}),
    ...(anchor ? { anchor } : {}),
    revealEventKind,
    key: ++restoreKey,
  })

  const rememberViewport = (token: string, position: RememberedSessionView) => {
    rememberedViewports.delete(token)
    rememberedViewports.set(token, position)
    if (rememberedViewports.size > 12) {
      const oldestToken = rememberedViewports.keys().next().value
      if (oldestToken) rememberedViewports.delete(oldestToken)
    }
  }

  const commit = (
    active: ActiveSessionView<FileHandle>,
    requestedLeafId: string | null,
    requestedEventId: string | null,
    restoreIntent: SessionViewRestoreIntent | null,
    navigation: readonly SessionNavigationFrame<FileHandle>[] = snapshot.navigation,
  ) => {
    const selected = reconcile(
      active.parsed,
      active.contextProjections,
      requestedLeafId,
      requestedEventId,
      snapshot.enabledKinds,
      buildView,
    )
    publish({
      ...snapshot,
      active,
      ...selected,
      loading: false,
      navigation,
      restoreIntent,
      loadError: null,
      actionError: null,
    })
  }

  const dispatchOpen = async (session: SessionListItem) => {
    const sequence = beginSessionChange()
    try {
      const key = sessionCacheKey(session.token, session.fileVersion)
      const cached = dependencies.cache.recall(key)
      let active: ActiveSessionView<FileHandle>
      if (cached) {
        active = cachedSession(session.token, session.fileVersion, cached, session)
      } else {
        const payload = await runSessionRequest(sequence, signal => dependencies.readServerSession(session.token, signal))
        if (!isLatest(sequence)) return
        const parsed = parsePiSession(dependencies.parseSession, payload.content, payload.relativePath)
        const contextProjections = payload.contextProjections ?? null
        const metadata = { ...session, modifiedAt: payload.modifiedAt, fileVersion: payload.fileVersion, relativePath: payload.relativePath }
        active = {
          token: session.token,
          metadata,
          source: { kind: 'server', token: session.token, fileVersion: payload.fileVersion },
          parsed,
          contextProjections,
        }
        rememberSession(dependencies.cache, session.token, payload.fileVersion, payload.modifiedAt, payload.content.length, parsed, contextProjections)
      }
      if (!isLatest(sequence)) return
      requirePiSession(active.parsed)
      commit(active, active.parsed.currentLeafId, null, makeRestore(null, 0), [])
    } catch (error) {
      if (!isLatest(sequence)) return
      update({ loading: false, loadError: isControllerError(error) ? error : failed(error) })
    }
  }

  const dispatchImport = async (source: ImportedSessionSource<FileHandle>) => {
    const sequence = beginSessionChange()
    try {
      const content = await dependencies.readImportedFile(source)
      if (!isLatest(sequence)) return
      const parsed = parsePiSession(dependencies.parseSession, content, source.name)
      const active: ActiveSessionView<FileHandle> = {
        token: null,
        metadata: null,
        source: { kind: 'file', imported: source },
        parsed,
        contextProjections: null,
      }
      commit(active, parsed.currentLeafId, null, makeRestore(null, 0), [])
    } catch (error) {
      if (!isLatest(sequence)) return
      update({ loading: false, loadError: isControllerError(error) ? error : failed(error) })
    }
  }

  const applyCatalog = (payload: SessionListResponse | null, error?: unknown) => {
    if (error) {
      update({
        catalog: {
          ...snapshot.catalog,
          loading: false,
          warnings: [error instanceof Error ? error.message : String(error)],
        },
      })
      return
    }
    if (payload) {
      const selectedProjectCwd = snapshot.catalog.selectedProjectCwd
      const selectedProjectStillExists = selectedProjectCwd !== null
        && payload.projects.some((project) => normalizePath(project.cwd) === normalizePath(selectedProjectCwd))
      update({
        catalog: {
          ...snapshot.catalog,
          projects: payload.projects,
          sessions: payload.sessions,
          root: payload.root,
          warnings: payload.warnings,
          currentCwd: snapshot.catalog.currentCwd ?? payload.currentCwd ?? null,
          selectedProjectCwd: selectedProjectStillExists ? selectedProjectCwd : null,
          loading: false,
        },
      })
    } else {
      update({
        catalog: {
          ...snapshot.catalog,
          loading: false,
        },
      })
    }
  }

  const dispatchLoadCatalog = async (autoOpen = false) => {
    const catalogSequence = beginCatalogLoad()
    let payload: SessionListResponse | null = null
    try {
      payload = await dependencies.refreshCatalog()
      if (!applyLatestCatalog(catalogSequence, payload)) return
    } catch (error) {
      applyLatestCatalog(catalogSequence, null, error)
      return
    }

    if (autoOpen && payload && payload.sessions.length > 0) {
      if (!snapshot.active && !snapshot.loading) {
        const initialSession = initialSessionForCatalog(payload, snapshot.catalog.currentCwd)
        if (initialSession) {
          await dispatchOpen(initialSession)
        }
      }
    }
  }

  const dispatchRefresh = async (viewport?: SessionViewViewport | null) => {
    const sequence = beginSessionChange()
    const activeAtStart = snapshot.active
    const catalogSequence = beginCatalogLoad()

    let catalogError: unknown = null
    const catalogPromise = Promise.resolve()
      .then(() => dependencies.refreshCatalog())
      .catch((err) => {
        catalogError = err
        return null
      })

    if (!activeAtStart) {
      const catalog = await catalogPromise
      const catalogIsCurrent = applyLatestCatalog(catalogSequence, catalog, catalogError)
      if (!isLatest(sequence)) return
      if (catalogIsCurrent && !snapshot.active && catalog && catalog.sessions.length > 0) {
        const initial = initialSessionForCatalog(catalog, snapshot.catalog.currentCwd)
        if (initial) {
          await dispatchOpen(initial)
          return
        }
      }
      update({ loading: false })
      return
    }

    try {
      if (activeAtStart.source.kind === 'file') {
        const [content, fetchedCatalog] = await Promise.all([
          dependencies.readImportedFile(activeAtStart.source.imported),
          catalogPromise,
        ])
        applyLatestCatalog(catalogSequence, fetchedCatalog, catalogError)
        if (!isLatest(sequence)) return
        const parsed = parsePiSession(dependencies.parseSession, content, activeAtStart.source.imported.name)
        const active = { ...activeAtStart, parsed }
        const selected = reconcile(
          parsed,
          null,
          snapshot.selectedLeafId,
          snapshot.selectedEventId,
          snapshot.enabledKinds,
          buildView,
        )
        const restoreIntent = makeRestore(selected.selectedEventId, viewport?.scrollTop, viewport?.anchor)
        commit(active, selected.selectedLeafId, selected.selectedEventId, restoreIntent)
        return
      }

      const serverSource = activeAtStart.source
      if (serverSource.kind !== 'server') throw new Error('Unsupported Session source')
      const catalog = await catalogPromise
      const catalogIsCurrent = applyLatestCatalog(catalogSequence, catalog, catalogError)
      if (!isLatest(sequence)) return

      const listedMetadata = catalogIsCurrent
        ? catalog?.sessions.find((item) => item.token === serverSource.token)
        : undefined
      if (listedMetadata && listedMetadata.fileVersion === serverSource.fileVersion) {
        publish({ ...snapshot, active: { ...activeAtStart, metadata: listedMetadata }, loading: false, loadError: null })
        return
      }

      const payload = await runSessionRequest(sequence, signal => dependencies.readServerSession(serverSource.token, signal))
      if (!isLatest(sequence)) return
      const parsed = parsePiSession(dependencies.parseSession, payload.content, payload.relativePath)
      const contextProjections = payload.contextProjections ?? null
      const previousMetadata = listedMetadata ?? activeAtStart.metadata
      if (!previousMetadata) throw new Error('Server session metadata is unavailable.')
      const metadata = {
        ...previousMetadata,
        modifiedAt: payload.modifiedAt,
        fileVersion: payload.fileVersion,
        relativePath: payload.relativePath,
      }
      const active: ActiveSessionView<FileHandle> = {
        token: serverSource.token,
        metadata,
        source: { kind: 'server', token: serverSource.token, fileVersion: payload.fileVersion },
        parsed,
        contextProjections,
      }
      rememberSession(dependencies.cache, serverSource.token, payload.fileVersion, payload.modifiedAt, payload.content.length, parsed, contextProjections)
      const selected = reconcile(
        parsed,
        contextProjections,
        snapshot.selectedLeafId,
        snapshot.selectedEventId,
        snapshot.enabledKinds,
        buildView,
      )
      const restoreIntent = makeRestore(selected.selectedEventId, viewport?.scrollTop, viewport?.anchor)
      commit(active, selected.selectedLeafId, selected.selectedEventId, restoreIntent)
    } catch (error) {
      if (!isLatest(sequence)) return
      update({ loading: false, loadError: isControllerError(error) ? error : failed(error) })
    }
  }

  const dispatchSubagent = async (
    reference: SubagentReference,
    sourceEventId?: string,
    viewport?: SessionViewViewport | null,
  ) => {
    const parent = snapshot.active
    if (!parent) return
    const sequence = beginSessionChange()
    const parentFrame = createFrame(parent, snapshot, viewport, sourceEventId)

    try {
      const parentRelative = parent.metadata?.relativePath ?? parent.parsed.sourceName
      const payload = await runSessionRequest(
        sequence,
        signal => dependencies.resolveSubagent(reference.targetFile, parentRelative, signal),
      )
      if (!isLatest(sequence)) return

      const token = payload.token
      const relativePath = payload.relativePath
      const modifiedAt = payload.modifiedAt
      const fileVersion = payload.fileVersion
      const cached = dependencies.cache.recall(sessionCacheKey(token, fileVersion))
      let parsed: ParsedSession
      let contextProjections: Record<string, ContextProjection> | null
      if (cached && parsedIsSession(cached.parsed)) {
        parsed = cached.parsed
        contextProjections = cached.contextProjections
      } else {
        parsed = parsePiSession(dependencies.parseSession, payload.content, payload.relativePath)
        contextProjections = payload.contextProjections ?? null
        rememberSession(
          dependencies.cache,
          token,
          payload.fileVersion,
          payload.modifiedAt,
          payload.content.length,
          parsed,
          contextProjections,
        )
      }

      const metadata: SessionListItem = {
        token,
        id: reference.targetFile,
        title: reference.agentName ? `${reference.agentName} (Subagent)` : `Subagent (${relativePath})`,
        cwd: parent.metadata?.cwd ?? parent.parsed.header?.cwd ?? '',
        modifiedAt,
        fileVersion,
        relativePath,
        ...(parent.parsed.header?.id !== undefined ? { parentSession: parent.parsed.header.id } : {}),
      }
      const active: ActiveSessionView<FileHandle> = {
        token,
        metadata,
        source: { kind: 'server', token, fileVersion },
        parsed,
        contextProjections,
      }
      const remembered = rememberedViewports.get(token)
      const selected = reconcile(
        active.parsed,
        active.contextProjections,
        remembered?.selectedLeafId ?? active.parsed.currentLeafId,
        remembered?.selectedEventId ?? null,
        snapshot.enabledKinds,
        buildView,
      )
      const restoreIntent = remembered
        ? makeRestore(selected.selectedEventId, remembered.viewport.scrollTop, remembered.viewport.anchor)
        : makeRestore(null, 0)
      commit(active, selected.selectedLeafId, selected.selectedEventId, restoreIntent, [...snapshot.navigation, parentFrame])
    } catch (error) {
      if (!isLatest(sequence)) return
      const failure = isControllerError(error) ? error : failed(error)
      update({ loading: false, actionError: failure })
    }
  }

  const dispatchReturn = async (targetIndex?: number, viewport?: SessionViewViewport | null) => {
    if (!snapshot.navigation.length) return
    const sequence = beginSessionChange()
    const current = snapshot.active
    if (current?.token && viewport) {
      rememberViewport(current.token, {
        selectedLeafId: snapshot.selectedLeafId,
        selectedEventId: snapshot.selectedEventId,
        viewport,
      })
    }
    const index = targetIndex ?? snapshot.navigation.length - 1
    const frame = snapshot.navigation[index]
    if (!frame) {
      update({ loading: false })
      return
    }
    try {
      let parsed: ParsedSession
      let contextProjections: Record<string, ContextProjection> | null
      let metadata = frame.metadata
      let source = frame.source

      if (frame.source.kind === 'file') {
        const content = await dependencies.readImportedFile(frame.source.imported)
        if (!isLatest(sequence)) return
        parsed = parsePiSession(dependencies.parseSession, content, frame.source.imported.name)
        contextProjections = null
      } else {
        const cached = dependencies.cache.recall(sessionCacheKey(frame.source.token, frame.source.fileVersion))
        if (cached) {
          parsed = cached.parsed
          contextProjections = cached.contextProjections
        } else {
          const frameToken = frame.source.token
          const payload = await runSessionRequest(
            sequence,
            signal => dependencies.readServerSession(frameToken, signal),
          )
          if (!isLatest(sequence)) return
          parsed = parsePiSession(dependencies.parseSession, payload.content, payload.relativePath)
          contextProjections = payload.contextProjections ?? null
          metadata = metadata ? { ...metadata, modifiedAt: payload.modifiedAt, fileVersion: payload.fileVersion, relativePath: payload.relativePath } : null
          source = { kind: 'server', token: frame.source.token, fileVersion: payload.fileVersion }
          rememberSession(
            dependencies.cache,
            frame.source.token,
            payload.fileVersion,
            payload.modifiedAt,
            payload.content.length,
            parsed,
            contextProjections,
          )
        }
      }
      requirePiSession(parsed)
      if (!isLatest(sequence)) return

      const active: ActiveSessionView<FileHandle> = {
        token: frame.token,
        metadata,
        source,
        parsed,
        contextProjections,
      }
      const selected = reconcile(
        parsed,
        contextProjections,
        frame.selectedLeafId,
        frame.selectedEventId,
        snapshot.enabledKinds,
        buildView,
      )
      const anchorExists = frame.timelineAnchor && selected.view.events.some((event) => event.id === frame.timelineAnchor?.eventId)
      const restoreIntent = makeRestore(
        selected.selectedEventId,
        frame.scrollTop,
        anchorExists ? frame.timelineAnchor : undefined,
      )
      const navigation = snapshot.navigation.slice(0, index)
      commit(active, selected.selectedLeafId, selected.selectedEventId, restoreIntent, navigation)
    } catch (error) {
      if (!isLatest(sequence)) return
      update({ loading: false, loadError: isControllerError(error) ? error : failed(error) })
    }
  }

  const setSelectedEvent = (eventId: string, jump: boolean) => {
    const event = snapshot.view?.events.find((candidate) => candidate.id === eventId)
    if (!event) return
    const enabledKinds = jump ? enableEventKind(snapshot.enabledKinds, event.kind) : snapshot.enabledKinds
    update({
      selectedEventId: eventId,
      enabledKinds,
      restoreIntent: jump ? makeRestore(eventId, undefined, undefined, true) : snapshot.restoreIntent,
    })
  }

  const dispatch = async (intent: SessionViewIntent<FileHandle>) => {
    switch (intent.type) {
      case 'load-catalog': return dispatchLoadCatalog(intent.autoOpen)
      case 'set-scope-mode': {
        update({ catalog: { ...snapshot.catalog, scopeMode: intent.mode } })
        return
      }
      case 'set-project-filter': {
        update({ catalog: { ...snapshot.catalog, selectedProjectCwd: intent.cwd } })
        return
      }
      case 'open': return dispatchOpen(intent.session)
      case 'import': return dispatchImport(intent.source)
      case 'refresh': return dispatchRefresh(intent.viewport)
      case 'open-subagent': return dispatchSubagent(intent.reference, intent.sourceEventId, intent.viewport)
      case 'return-to-parent': return dispatchReturn(intent.targetIndex, intent.viewport)
      case 'select-event': setSelectedEvent(intent.eventId, false); return
      case 'jump-to-event': setSelectedEvent(intent.eventId, true); return
      case 'jump-to-entry': {
        const events = snapshot.view?.events.filter((event) => event.entryId === intent.entryId) ?? []
        const target = primaryEventForEntry(events)
        if (!target) return
        setSelectedEvent(target.id, true)
        return
      }
      case 'select-branch': {
        const active = snapshot.active
        if (!active || !active.parsed.branches.some((branch) => branch.leafId === intent.leafId)) return
        const selected = activeView(active.parsed, active.contextProjections, intent.leafId, buildView)
        const currentEvent = selectedEventFor(selected.view, snapshot.selectedEventId, snapshot.enabledKinds)
        update({
          selectedLeafId: selected.leafId,
          view: selected.view,
          contextProjection: selected.projection,
          selectedEventId: currentEvent,
          restoreIntent: currentEvent === snapshot.selectedEventId
            ? snapshot.restoreIntent
            : makeRestore(currentEvent),
        })
        return
      }
      case 'toggle-event-kind': {
        const enabledKinds = new Set(snapshot.enabledKinds)
        if (enabledKinds.has(intent.kind)) enabledKinds.delete(intent.kind)
        else enabledKinds.add(intent.kind)
        update({ enabledKinds })
        return
      }
      case 'toggle-all-event-kinds': {
        const allSelected = allEventKinds.every((kind) => snapshot.enabledKinds.has(kind))
        update({ enabledKinds: allSelected ? new Set() : new Set(allEventKinds) })
        return
      }
      case 'ensure-event-kind': {
        if (snapshot.enabledKinds.has(intent.kind)) return
        const enabledKinds = new Set(snapshot.enabledKinds)
        enabledKinds.add(intent.kind)
        update({ enabledKinds })
        return
      }
      case 'acknowledge-timeline-restore':
        if (snapshot.restoreIntent?.key === intent.key) update({ restoreIntent: null })
        return
      case 'dismiss-action-error': update({ actionError: null }); return
      case 'dismiss-load-error': update({ loadError: null }); return
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispatch,
  }
}

function createFrame<FileHandle>(
  active: ActiveSessionView<FileHandle>,
  snapshot: SessionViewSnapshot<FileHandle>,
  viewport: SessionViewViewport | null | undefined,
  sourceEventId?: string,
): SessionNavigationFrame<FileHandle> {
  return {
    token: active.token,
    metadata: active.metadata,
    source: active.source,
    selectedLeafId: snapshot.selectedLeafId,
    selectedEventId: snapshot.selectedEventId,
    scrollTop: viewport?.scrollTop ?? 0,
    timelineAnchor: viewport?.anchor ?? (sourceEventId ? { eventId: sourceEventId, offset: 0 } : null),
  }
}

function isControllerError(error: unknown): error is SessionViewError {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'missing-token'
    || code === 'invalid-session'
    || code === 'subagent-transcript-only'
    || code === 'operation-failed'
}
