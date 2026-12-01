import { ChevronDown, FileJson2, FolderOpen, LoaderCircle, MessageSquareText } from 'lucide-react'
import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso, type Components, type ListRange, type ScrollerProps, type VirtuosoHandle } from 'react-virtuoso'
import type { ProjectSummary, SessionListItem } from '../../core/types'
import { normalizePath } from '../../core/path'
import { formatDateTime } from '../../core/format'
import { useI18n } from '../i18n'
import { PanelHeader } from './PanelHeader'
import { TabList } from './TabList'

interface SessionListContext {
  label: string
  activeDescendant: string | undefined
  onBlur: () => void
  onFocus: () => void
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void
}

const SessionListScroller: NonNullable<Components<SessionListItem, SessionListContext>['Scroller']> = forwardRef<
  HTMLDivElement,
  ScrollerProps & { context: SessionListContext }
>(({ context, ...props }, ref) => (
  <div
    {...props}
    ref={ref}
    className="session-list"
    role="listbox"
    aria-label={context.label}
    aria-activedescendant={context.activeDescendant}
    tabIndex={0}
    onBlur={context.onBlur}
    onFocus={context.onFocus}
    onKeyDown={context.onKeyDown}
  />
))

interface SessionSidebarProps {
  projects: ProjectSummary[]
  sessions: SessionListItem[]
  selectedToken: string | null
  root: string
  loading: boolean
  warnings: string[]
  currentCwd: string | null
  scopeMode: 'current' | 'all'
  selectedProjectCwd: string | null
  onScopeModeChange: (mode: 'current' | 'all') => void
  onProjectFilterChange: (cwd: string | null) => void
  onSelect: (session: SessionListItem) => void
  onImport: () => void
}

export function SessionSidebar({
  projects,
  sessions,
  selectedToken,
  root,
  loading,
  warnings,
  currentCwd,
  scopeMode,
  selectedProjectCwd,
  onScopeModeChange,
  onProjectFilterChange,
  onSelect,
  onImport,
}: SessionSidebarProps) {
  const { t } = useI18n()
  const listRef = useRef<VirtuosoHandle>(null)
  const [activeToken, setActiveToken] = useState<string | null>(null)
  const [listFocused, setListFocused] = useState(false)
  const [visibleRange, setVisibleRange] = useState<ListRange | null>(null)

  const effectiveCurrentCwd = useMemo(() => {
    if (currentCwd) return currentCwd
    return projects[0]?.cwd ?? null
  }, [currentCwd, projects])

  const currentProject = useMemo(() => {
    if (!effectiveCurrentCwd) return null
    return projects.find((p) => normalizePath(p.cwd) === normalizePath(effectiveCurrentCwd)) ?? null
  }, [projects, effectiveCurrentCwd])

  const currentProjectCount = currentProject?.count ?? 0
  const filteredSessions = useMemo(() => {
    if (scopeMode === 'current') {
      if (!effectiveCurrentCwd) return sessions
      const normEffective = normalizePath(effectiveCurrentCwd)
      return sessions.filter((s) => normalizePath(s.cwd) === normEffective)
    }
    if (selectedProjectCwd) {
      const normSelected = normalizePath(selectedProjectCwd)
      return sessions.filter((s) => normalizePath(s.cwd) === normSelected)
    }
    return sessions
  }, [sessions, scopeMode, effectiveCurrentCwd, selectedProjectCwd])
  const activeIndex = useMemo(
    () => activeToken ? filteredSessions.findIndex((session) => session.token === activeToken) : -1,
    [activeToken, filteredSessions],
  )

  useEffect(() => {
    if (activeToken && activeIndex < 0) setActiveToken(null)
  }, [activeIndex, activeToken])

  const preferredVisibleIndex = useCallback(() => {
    if (filteredSessions.length === 0) return -1
    if (visibleRange) {
      if (activeIndex >= visibleRange.startIndex && activeIndex <= visibleRange.endIndex) return activeIndex
      const selectedIndex = selectedToken
        ? filteredSessions.findIndex((session) => session.token === selectedToken)
        : -1
      if (selectedIndex >= visibleRange.startIndex && selectedIndex <= visibleRange.endIndex) return selectedIndex
      return Math.min(filteredSessions.length - 1, visibleRange.startIndex)
    }
    const selectedIndex = selectedToken
      ? filteredSessions.findIndex((session) => session.token === selectedToken)
      : -1
    return selectedIndex >= 0 ? selectedIndex : 0
  }, [activeIndex, filteredSessions, selectedToken, visibleRange])

  const activateIndex = useCallback((index: number) => {
    const bounded = Math.max(0, Math.min(filteredSessions.length - 1, index))
    const session = filteredSessions[bounded]
    if (!session) return
    setActiveToken(session.token)
    listRef.current?.scrollIntoView({ index: bounded, behavior: 'auto' })
  }, [filteredSessions])

  const onListFocus = useCallback(() => {
    setListFocused(true)
    const preferred = preferredVisibleIndex()
    if (preferred >= 0 && preferred !== activeIndex) activateIndex(preferred)
  }, [activateIndex, activeIndex, preferredVisibleIndex])

  useEffect(() => {
    if (!listFocused || filteredSessions.length === 0 || !visibleRange) return
    if (activeIndex >= 0) return
    const preferred = preferredVisibleIndex()
    if (preferred >= 0) activateIndex(preferred)
  }, [activateIndex, activeIndex, filteredSessions.length, listFocused, preferredVisibleIndex, visibleRange])

  const onListKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (filteredSessions.length === 0) return
    const selectedIndex = selectedToken
      ? filteredSessions.findIndex((session) => session.token === selectedToken)
      : -1
    const activeIsVisible = activeIndex >= 0 && visibleRange
      && activeIndex >= visibleRange.startIndex && activeIndex <= visibleRange.endIndex
    const current = activeIsVisible
      ? activeIndex
      : visibleRange?.startIndex ?? (activeIndex >= 0 ? activeIndex : Math.max(0, selectedIndex))
    let next: number | null = null
    if (event.key === 'ArrowDown') next = Math.min(filteredSessions.length - 1, current + 1)
    else if (event.key === 'ArrowUp') next = Math.max(0, current - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = filteredSessions.length - 1
    if (next !== null) {
      event.preventDefault()
      activateIndex(next)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const session = filteredSessions[current]
      if (!session) return
      event.preventDefault()
      onSelect(session)
    }
  }, [activateIndex, activeIndex, filteredSessions, onSelect, selectedToken, visibleRange])

  const onListRangeChanged = useCallback((range: ListRange) => {
    setVisibleRange(range)
  }, [])

  const activeDescendant = listFocused && activeIndex >= 0 && visibleRange
    && activeIndex >= visibleRange.startIndex && activeIndex <= visibleRange.endIndex
    ? `session-option-${activeIndex}`
    : undefined

  return (
    <aside className="session-sidebar" aria-label={t.sidebar.heading}>
      <PanelHeader
        className="sidebar-heading"
        title={t.sidebar.heading}
        subtitle={loading
          ? t.sidebar.scanning
          : scopeMode === 'current'
            ? t.sidebar.recordsCountCurrent(filteredSessions.length)
            : t.sidebar.recordsCountAll(filteredSessions.length)}
        action={loading ? <LoaderCircle className="spin" size={18} aria-label={t.common.loading} /> : undefined}
      />

      <div className="sidebar-scope" aria-label={t.sidebar.scopeSwitcher}>
        <TabList
          items={[
            { value: 'current', label: t.sidebar.scopeCurrentCompact(currentProjectCount), accessibleLabel: t.sidebar.scopeCurrent(currentProjectCount), title: t.sidebar.scopeCurrentTooltip(effectiveCurrentCwd) },
            { value: 'all', label: t.sidebar.scopeAll(sessions.length), title: t.sidebar.scopeAllTooltip },
          ]}
          value={scopeMode}
          onChange={onScopeModeChange}
          label={t.sidebar.scopeSwitcher}
          idPrefix="sidebar-scope"
          panelId="sidebar-sessions-panel"
        />

        {scopeMode === 'all' && projects.length > 1 && (
          <select
            className="project-select"
            value={selectedProjectCwd ?? ''}
            onChange={(e) => onProjectFilterChange(e.target.value || null)}
            aria-label={t.sidebar.filterByProject}
            title={t.sidebar.selectedProjectTooltip(selectedProjectCwd)}
          >
            <option value="" title={t.sidebar.allProjectsOptionTooltip}>{t.sidebar.allProjectsOption(sessions.length)}</option>
            {projects.map((p) => (
              <option key={p.cwd} value={p.cwd} title={t.sidebar.projectOptionTooltip(p.cwd)}>
                {p.name} ({p.count})
              </option>
            ))}
          </select>
        )}
      </div>

      {warnings.length === 1 && <div className="sidebar-warning" role="status">{warnings[0]}</div>}
      {warnings.length > 1 && (
        <details className="sidebar-warning sidebar-warning-list">
          <summary>{t.sidebar.warningsSummary(warnings.length)}<ChevronDown size={14} aria-hidden="true" /></summary>
          <ul>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
        </details>
      )}

      <div
        className="sidebar-sessions-panel"
        id="sidebar-sessions-panel"
        role="tabpanel"
        aria-labelledby={scopeMode === 'current' ? 'sidebar-scope-current' : 'sidebar-scope-all'}
      >
        {(loading || filteredSessions.length > 0) && (
          <Virtuoso
            ref={listRef}
            style={{ height: '100%' }}
            data={filteredSessions}
            context={{
              label: t.sidebar.heading,
              activeDescendant,
              onBlur: () => setListFocused(false),
              onFocus: onListFocus,
              onKeyDown: onListKeyDown,
            }}
            components={{ Scroller: SessionListScroller }}
            computeItemKey={(_, session) => session.token}
            defaultItemHeight={64}
            overscan={160}
            rangeChanged={onListRangeChanged}
            itemContent={(index, session) => (
              <div
                id={`session-option-${index}`}
                className={`session-item${selectedToken === session.token ? ' is-selected' : ''}${listFocused && activeToken === session.token ? ' is-keyboard-active' : ''}`}
                role="option"
                aria-selected={selectedToken === session.token}
                aria-posinset={index + 1}
                aria-setsize={filteredSessions.length}
                onClick={() => {
                  setActiveToken(session.token)
                  onSelect(session)
                }}
                title={session.cwd || undefined}
              >
                <MessageSquareText size={16} aria-hidden="true" />
                <span className="session-item-copy">
                  <strong>{session.title}</strong>
                  <span>
                    {formatDateTime(session.timestamp ?? session.modifiedAt)}
                    {scopeMode === 'all' && session.projectName ? ` · ${session.projectName}` : ''}
                  </span>
                </span>
              </div>
            )}
          />
        )}

        {!loading && filteredSessions.length === 0 && sessions.length > 0 && scopeMode === 'current' && (
          <div className="sidebar-empty">
            <FileJson2 size={22} />
            <p>{t.sidebar.emptyCurrent}</p>
            <button className="text-link-button" type="button" onClick={() => onScopeModeChange('all')}>
              {t.sidebar.viewAllProjectsButton(sessions.length)}
            </button>
          </div>
        )}

        {!loading && sessions.length === 0 && (
          <div className="sidebar-empty">
            <FileJson2 size={22} />
            <p>{t.sidebar.emptyAll}</p>
          </div>
        )}
      </div>

      <div className="sidebar-footer">
        <button className="import-button" type="button" onClick={onImport}>
          <FolderOpen size={16} />
          {t.sidebar.openJsonl}
        </button>

        <div className="session-root" title={root}>
          <span>{t.sidebar.readOnlyDir}</span>
          <code>{root || t.sidebar.notConnected}</code>
        </div>
      </div>
    </aside>
  )
}
