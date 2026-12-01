import { AlertTriangle, Bot, Boxes, Brain, CheckCheck, CheckCircle2, ChevronDown, CircleUserRound, Cog, CornerDownRight, EyeOff, ScrollText, Square, Wrench, XCircle } from 'lucide-react'
import { GroupedVirtuoso, type GroupedVirtuosoHandle, type GroupProps, type ListRange } from 'react-virtuoso'
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { buildCausalLayout, causalLaneX, type CausalEventLayout } from '../../core/causal-layout'
import { allEventKinds } from '../../core/event-kinds'
import { formatClock, formatDuration } from '../../core/format'
import type { ContextProjection, EventKind, ParsedSession, SubagentReference, TimelineEvent, TimelineTurn } from '../../core/types'
import { useI18n } from '../i18n'
import { SubagentControl } from './SubagentControl'

const kindMeta: Record<EventKind, { icon: ComponentType<{ size?: number; className?: string }>; color: string }> = {
  'system-prompt': { icon: ScrollText, color: 'var(--event-system-prompt)' },
  'tool-definitions': { icon: Boxes, color: 'var(--event-tool-definitions)' },
  user: { icon: CircleUserRound, color: 'var(--event-user)' },
  assistant: { icon: Bot, color: 'var(--event-assistant)' },
  thinking: { icon: Brain, color: 'var(--event-thinking)' },
  'tool-call': { icon: Wrench, color: 'var(--event-tool-call)' },
  'tool-result': { icon: CheckCircle2, color: 'var(--event-tool-result)' },
  system: { icon: Cog, color: 'var(--event-system)' },
}

interface TimelineProps {
  session: ParsedSession
  turns: TimelineTurn[]
  allEvents: TimelineEvent[]
  selectedEventId: string | null
  restorePosition?: { eventId: string | null; scrollTop?: number; anchor?: TimelineAnchor; revealEventKind?: boolean; key: number } | null
  selectedLeafId: string | null
  contextProjection?: ContextProjection
  enabledKinds: ReadonlySet<EventKind>
  onSelectEvent: (event: TimelineEvent) => void
  onSelectBranch: (leafId: string) => void
  onToggleKind: (kind: EventKind) => void
  onToggleAllKinds: () => void
  onEnsureEventKindEnabled: (kind: EventKind) => void
  onRestorePositionApplied: (key: number) => void
  onOpenSubagent?: (subagent: SubagentReference, sourceEventId?: string) => void
}

export interface TimelineAnchor {
  eventId: string
  offset: number
}

export interface TimelineViewport {
  scrollTop: number
  anchor: TimelineAnchor | null
}

export interface TimelineHandle {
  getViewport: () => TimelineViewport | null
}

interface LlmOutputGroup {
  id: string
  events: TimelineEvent[]
  isLlmOutput: boolean
}

interface LlmOutputBoundary {
  id: string
  isStart: boolean
  isEnd: boolean
}

interface TimelineItem {
  event: TimelineEvent
  turnId: string
  llmOutputBoundary?: LlmOutputBoundary
}

function VirtualizedTurnGroup({ children, style, ...dataAttributes }: GroupProps) {
  return <section className="turn-group" role="rowgroup" style={style} {...dataAttributes}>{children}</section>
}

const timelineComponents = { Group: VirtualizedTurnGroup }

function isLlmOutputEvent(event: TimelineEvent): boolean {
  return event.kind === 'assistant' || event.kind === 'thinking' || event.kind === 'tool-call'
}

function groupLlmOutputEvents(events: TimelineEvent[]): LlmOutputGroup[] {
  const groups: LlmOutputGroup[] = []
  for (const event of events) {
    const shouldGroup = isLlmOutputEvent(event)
    const previous = groups.at(-1)
    if (shouldGroup && previous?.isLlmOutput && previous.id === event.entryId) {
      previous.events.push(event)
    } else {
      groups.push({
        id: shouldGroup ? event.entryId : event.id,
        events: [event],
        isLlmOutput: shouldGroup,
      })
    }
  }
  return groups
}

const EventRow = memo(function EventRow({ event, index, eventCount, turnId, selected, focused, causal, maxLanes, highlightedCallId, mutedCallIds, clockLabel, llmOutputBoundary, onSelectEvent, onFocusEvent, onOpenSubagent }: {
  event: TimelineEvent
  index: number
  eventCount: number
  turnId: string
  selected: boolean
  focused: boolean
  causal: CausalEventLayout
  maxLanes: number
  highlightedCallId?: string
  mutedCallIds?: Set<string>
  clockLabel: string
  llmOutputBoundary?: LlmOutputBoundary
  onSelectEvent: (event: TimelineEvent) => void
  onFocusEvent: (index: number) => void
  onOpenSubagent?: (subagent: SubagentReference, sourceEventId?: string) => void
}) {
  const { t, localizeTitle, localizeSummary } = useI18n()
  const subagentReferences = event.subagents?.length
    ? event.subagents
    : event.subagent ? [event.subagent] : []
  const meta = kindMeta[event.kind]
  const Icon = event.kind === 'tool-result' && event.isError ? XCircle : meta.icon
  const isPairRelated = Boolean(highlightedCallId && event.toolCallId === highlightedCallId)
  const charCount = event.content?.length
  const llmOutputClasses = llmOutputBoundary
    ? ` is-llm-output-group${llmOutputBoundary.isStart ? ' llm-output-group-start' : ''}${llmOutputBoundary.isEnd ? ' llm-output-group-end' : ''}`
    : ''
  const contextStateLabel = event.contextExclusion
    ? event.contextExclusion.state === 'omitted' ? t.timeline.contextOmitted : t.timeline.contextNotInContext
    : undefined
  const accessibilityLabel = t.timeline.eventAccessibleLabel(
    localizeTitle(event.title), clockLabel, index + 1, eventCount, focused, selected,
  )

  return (
    <div
      className={`event-row event--${event.kind}${selected ? ' is-selected' : ''}${focused ? ' is-focused' : ''}${isPairRelated ? ' is-pair-related' : ''}${llmOutputClasses}`}
      role="row"
      aria-selected={selected}
      id={`event-row-${event.id}`}
      data-event-id={event.id}
      data-turn-id={turnId}
      aria-label={contextStateLabel ? `${accessibilityLabel} · ${contextStateLabel}` : accessibilityLabel}
      onMouseDown={(mouseEvent) => {
        if (mouseEvent.button !== 0
          || (mouseEvent.target instanceof Element && mouseEvent.target.closest('.event-subagent-tag, .event-subagent-choice'))) return
        onFocusEvent(index)
      }}
      onClick={() => {
        onFocusEvent(index)
        onSelectEvent(event)
      }}
      data-llm-output-group={llmOutputBoundary?.id}
      data-tool-call-id={event.toolCallId}
      style={{ '--event-color': event.isError ? 'var(--event-error)' : meta.color } as React.CSSProperties}
    >
      <span className="event-time" role="gridcell">
        <span>{clockLabel}</span>
        {event.gapMs != null && <small>+{formatDuration(event.gapMs)}</small>}
      </span>
      <span className="event-track" aria-hidden="true">
        <span className="track-dot"><Icon size={14} /></span>
        {causal.segments.map((segment) => {
          const isHighlighted = highlightedCallId === segment.callId
          const isMuted = Boolean(mutedCallIds?.has(segment.callId))
          return (
            <span
              className={`causal-rail causal-rail--${segment.phase}${isHighlighted ? ' is-highlighted' : ''}${isMuted ? ' is-muted' : ''}`}
              data-call-id={segment.callId}
              key={segment.callId}
              style={{ '--lane-x': `${causalLaneX(segment.lane, maxLanes)}px` } as React.CSSProperties}
            />
          )
        })}
      </span>
      <span className="event-copy" role="gridcell">
        <span className="event-title-line">
          <strong>{localizeTitle(event.title)}</strong>
          {causal.eventLane != null && <span className="lane-label">#{causal.eventLane + 1}</span>}
          {event.kind === 'tool-result' && (
            <span className={`event-status ${event.isError ? 'is-error' : 'is-success'}`}>
              {event.isError ? t.common.failed : t.common.success}
            </span>
          )}
          {event.kind === 'tool-call' && event.subagent && (
            <SubagentControl
              eventId={event.id}
              references={subagentReferences}
              onSelect={() => onSelectEvent(event)}
              onOpen={(reference) => onOpenSubagent?.(reference, event.id)}
            />
          )}
          {charCount != null && event.kind !== 'system' && (
            <span className="event-char-count">{t.common.chars(charCount)}</span>
          )}
          {event.contextExclusion && (
            <span
              className="event-context-mark"
              aria-hidden="true"
              title={event.contextExclusion.state === 'omitted' ? t.timeline.contextOmittedTitle : t.timeline.contextNotInContextTitle}
            >
              <EyeOff size={12} />
              <span>{contextStateLabel}</span>
            </span>
          )}
          {event.contextEdit && (
            <span className="event-context-target" aria-hidden="true" title={t.timeline.contextTargetTitle}>
              <CornerDownRight size={12} />
              <span>
                {event.contextEdit.targetOnBranch
                  ? t.timeline.contextTarget(event.summary.replace(/^Target: /, ''))
                  : t.timeline.contextTargetMissing}
              </span>
            </span>
          )}
        </span>
        <span className="event-summary">{localizeSummary(event)}</span>
      </span>
      {focused && <span className="event-focus-ring" aria-hidden="true" />}
    </div>
  )
})

export const Timeline = forwardRef<TimelineHandle, TimelineProps>(function Timeline({
  session,
  turns,
  allEvents,
  selectedEventId,
  restorePosition,
  selectedLeafId,
  contextProjection,
  enabledKinds,
  onSelectEvent,
  onSelectBranch,
  onToggleKind,
  onToggleAllKinds,
  onEnsureEventKindEnabled,
  onRestorePositionApplied,
  onOpenSubagent,
}, ref) {
  const { t, localizeTitle } = useI18n()
  const causalLayout = useMemo(() => buildCausalLayout(allEvents), [allEvents])
  const selectedEvent = useMemo(
    () => allEvents.find((event) => event.id === selectedEventId),
    [allEvents, selectedEventId],
  )
  const contextSummary = contextProjection
    ? t.timeline.contextSummary(contextProjection.messageCount, Object.keys(contextProjection.excluded).length)
    : null
  const highlightedCallId = selectedEvent?.toolCallId

  const onSelectEventRef = useRef(onSelectEvent)
  onSelectEventRef.current = onSelectEvent
  const stableSelectEvent = useCallback((event: TimelineEvent) => onSelectEventRef.current(event), [])

  const onOpenSubagentRef = useRef(onOpenSubagent)
  onOpenSubagentRef.current = onOpenSubagent
  const stableOpenSubagent = useCallback((subagent: SubagentReference, sourceEventId?: string) => {
    onOpenSubagentRef.current?.(subagent, sourceEventId)
  }, [])

  const mutedCallIds = useMemo(() => {
    if (!highlightedCallId) return new Set<string>()

    const groupCallIds = new Set<string>()

    // 1. Sibling tool calls dispatched in the same LLM assistant entry
    const toolCallEvent = allEvents.find((e) => e.kind === 'tool-call' && e.toolCallId === highlightedCallId)
    if (toolCallEvent) {
      for (const ev of allEvents) {
        if (ev.entryId === toolCallEvent.entryId && ev.toolCallId && ev.toolCallId !== highlightedCallId) {
          groupCallIds.add(ev.toolCallId)
        }
      }
    }

    // 2. Tool calls that concurrently overlap with highlightedCallId in causal segments
    const overlappingGraph = new Map<string, Set<string>>()
    for (const layout of causalLayout.byEventId.values()) {
      const activeIds = layout.segments.map((s) => s.callId)
      if (activeIds.length > 1) {
        for (const id of activeIds) {
          let set = overlappingGraph.get(id)
          if (!set) {
            set = new Set()
            overlappingGraph.set(id, set)
          }
          for (const other of activeIds) {
            if (other !== id) set.add(other)
          }
        }
      }
    }

    const queue = [highlightedCallId, ...groupCallIds]
    const visited = new Set<string>([highlightedCallId])
    while (queue.length > 0) {
      const current = queue.pop()
      if (current === undefined) break
      const neighbors = overlappingGraph.get(current)
      if (neighbors) {
        for (const neighbor of neighbors) {
          if (!visited.has(neighbor)) {
            visited.add(neighbor)
            groupCallIds.add(neighbor)
            queue.push(neighbor)
          }
        }
      }
    }

    return groupCallIds
  }, [highlightedCallId, allEvents, causalLayout])

  const visibleEventCount = useMemo(() => turns.reduce((count, turn) => count + turn.events.length, 0), [turns])
  const allSelected = allEventKinds.length > 0 && allEventKinds.every((kind) => enabledKinds.has(kind))

  const llmOutputBoundaries = useMemo(() => {
    const boundaries = new Map<string, LlmOutputBoundary>()
    for (const turn of turns) {
      for (const group of groupLlmOutputEvents(turn.events)) {
        if (!group.isLlmOutput) continue
        group.events.forEach((event, index) => {
          boundaries.set(event.id, {
            id: group.id,
            isStart: index === 0,
            isEnd: index === group.events.length - 1,
          })
        })
      }
    }
    return boundaries
  }, [turns])

  const timelineItems = useMemo<TimelineItem[]>(() => turns.flatMap((turn) => turn.events.map((event) => {
    const llmOutputBoundary = llmOutputBoundaries.get(event.id)
    return {
      event,
      turnId: turn.id,
      ...(llmOutputBoundary ? { llmOutputBoundary } : {}),
    }
  })), [llmOutputBoundaries, turns])
  const groupCounts = useMemo(() => turns.map((turn) => turn.events.length), [turns])
  const timelineItemKey = useCallback((index: number) => timelineItems[index]?.event.id ?? index, [timelineItems])
  const eventIndexById = useMemo(() => new Map(timelineItems.map(({ event }, index) => [event.id, index])), [timelineItems])
  const clockLabels = useMemo(
    () => new Map(allEvents.map((event) => [event.id, formatClock(event.timestamp)])),
    [allEvents],
  )

  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const virtuosoRef = useRef<GroupedVirtuosoHandle>(null)
  const [focusedEventId, setFocusedEventId] = useState<string | null>(null)
  const [activeDescendant, setActiveDescendant] = useState<string | undefined>()
  const focusedEventIdRef = useRef<string | null>(null)
  const visibleRangeRef = useRef<ListRange | null>(null)
  const focusedEventIndexRef = useRef<number | null>(null)
  const pendingFocusEventIdRef = useRef<string | null>(null)
  const focusRequestRef = useRef(0)
  const restoreFrameRef = useRef<number | null>(null)
  const setScrollContainer = useCallback((element: HTMLElement | Window | null) => {
    scrollContainerRef.current = element instanceof HTMLElement ? element : null
  }, [])

  const getViewport = useCallback((): TimelineViewport | null => {
    const container = scrollContainerRef.current
    if (!container) return null

    const bounds = container.getBoundingClientRect()
    const viewportTop = bounds.top + container.clientTop
    const viewportBottom = viewportTop + container.clientHeight
    const firstVisible = [...container.querySelectorAll<HTMLElement>('.event-row')].find((row) => {
      const rowBounds = row.getBoundingClientRect()
      return rowBounds.bottom > viewportTop && rowBounds.top < viewportBottom
    })
    const eventId = firstVisible?.dataset.eventId

    return {
      scrollTop: container.scrollTop,
      anchor: eventId && firstVisible
        ? { eventId, offset: firstVisible.getBoundingClientRect().top - viewportTop }
        : null,
    }
  }, [])

  useImperativeHandle(ref, () => ({ getViewport }), [getViewport])

  const setFocusedEvent = useCallback((eventId: string | null) => {
    focusedEventIdRef.current = eventId
    setFocusedEventId(eventId)
  }, [])

  const syncActiveDescendant = useCallback((eventId: string | null, index: number | null) => {
    const range = visibleRangeRef.current
    const next = eventId && index != null && range
      && index >= range.startIndex && index <= range.endIndex
      ? `event-row-${eventId}`
      : undefined
    setActiveDescendant((current) => current === next ? current : next)
  }, [])

  const onFocusEvent = useCallback((index: number) => {
    focusRequestRef.current += 1
    pendingFocusEventIdRef.current = null
    focusedEventIndexRef.current = index
    const eventId = timelineItems[index]?.event.id ?? null
    setFocusedEvent(eventId)
    syncActiveDescendant(eventId, eventId ? index : null)
    scrollContainerRef.current?.focus()
  }, [setFocusedEvent, syncActiveDescendant, timelineItems])

  const focusEventAtIndex = useCallback((index: number) => {
    const item = timelineItems[index]
    if (!item) return

    focusedEventIndexRef.current = index
    pendingFocusEventIdRef.current = item.event.id
    setFocusedEvent(null)
    syncActiveDescendant(null, null)
    const request = ++focusRequestRef.current
    virtuosoRef.current?.scrollIntoView({
      index,
      behavior: 'auto',
      done: () => {
        if (focusRequestRef.current !== request) return
        pendingFocusEventIdRef.current = null
        setFocusedEvent(item.event.id)
        syncActiveDescendant(item.event.id, index)
      },
    })
  }, [setFocusedEvent, syncActiveDescendant, timelineItems])

  const onMoveFocus = useCallback((direction: -1 | 1) => {
    const focusedIndex = focusedEventIndexRef.current
    const visibleRange = visibleRangeRef.current
    const currentIndex = focusedIndex != null && visibleRange
      && focusedIndex >= visibleRange.startIndex && focusedIndex <= visibleRange.endIndex
      ? focusedIndex
      : visibleRange?.startIndex ?? focusedIndex ?? 0
    const nextIndex = Math.max(0, Math.min(timelineItems.length - 1, currentIndex + direction))
    if (nextIndex !== currentIndex) focusEventAtIndex(nextIndex)
  }, [focusEventAtIndex, timelineItems.length])

  useEffect(() => {
    const focusedIndex = focusedEventId == null ? undefined : eventIndexById.get(focusedEventId)
    if ((focusedEventId != null && focusedIndex == null)
      || (pendingFocusEventIdRef.current != null && !eventIndexById.has(pendingFocusEventIdRef.current))) {
      focusRequestRef.current += 1
      pendingFocusEventIdRef.current = null
      focusedEventIndexRef.current = null
      setFocusedEvent(null)
      syncActiveDescendant(null, null)
      if (scrollContainerRef.current === document.activeElement && timelineItems.length > 0) {
        focusEventAtIndex(0)
      }
    } else if (focusedIndex != null) {
      focusedEventIndexRef.current = focusedIndex
      syncActiveDescendant(focusedEventId, focusedIndex)
    }
  }, [eventIndexById, focusEventAtIndex, focusedEventId, setFocusedEvent, syncActiveDescendant, timelineItems.length])

  const onTimelineFocus = useCallback((focusEvent: React.FocusEvent<HTMLDivElement>) => {
    if (focusEvent.target !== focusEvent.currentTarget || timelineItems.length === 0) return
    const focusedIndex = focusedEventIndexRef.current
    const visibleRange = visibleRangeRef.current
    if (visibleRange
      && (focusedIndex == null || focusedIndex < visibleRange.startIndex || focusedIndex > visibleRange.endIndex)) {
      onFocusEvent(visibleRange.startIndex)
      return
    }
    if (focusedIndex == null) focusEventAtIndex(0)
  }, [focusEventAtIndex, onFocusEvent, timelineItems.length])

  const onTimelineKeyDown = useCallback((keyboardEvent: React.KeyboardEvent<HTMLDivElement>) => {
    // Nested subagent controls own their keyboard events; the grid handles only its own focus.
    if (keyboardEvent.target !== keyboardEvent.currentTarget) return
    if (keyboardEvent.key === 'ArrowUp' || keyboardEvent.key === 'ArrowDown') {
      keyboardEvent.preventDefault()
      onMoveFocus(keyboardEvent.key === 'ArrowUp' ? -1 : 1)
      return
    }

    if (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') {
      keyboardEvent.preventDefault()
      const current = focusedEventIndexRef.current
      const visibleRange = visibleRangeRef.current
      const focusedIndex = current != null && visibleRange
        && current >= visibleRange.startIndex && current <= visibleRange.endIndex
        ? current
        : visibleRange?.startIndex ?? current ?? 0
      const item = timelineItems[focusedIndex]
      if (item) stableSelectEvent(item.event)
    }
  }, [onMoveFocus, stableSelectEvent, timelineItems])

  const onRangeChanged = useCallback((range: ListRange) => {
    visibleRangeRef.current = range
    syncActiveDescendant(focusedEventIdRef.current, focusedEventIndexRef.current)
  }, [syncActiveDescendant])

  const focusedEventIndex = focusedEventId == null ? undefined : eventIndexById.get(focusedEventId)
  const focusedItem = focusedEventIndex == null ? undefined : timelineItems[focusedEventIndex]
  const focusedAnnouncement = focusedItem && focusedEventIndex != null
    ? t.timeline.keyboardAnnouncement(
      localizeTitle(focusedItem.event.title),
      focusedEventIndex + 1,
      timelineItems.length,
      selectedEvent ? localizeTitle(selectedEvent.title) : t.inspector.selectEvent,
    )
    : ''

  const correctAnchorOffset = useCallback((anchor: TimelineAnchor) => {
    const container = scrollContainerRef.current
    if (!container) return null

    const row = [...container.querySelectorAll<HTMLElement>('.event-row')]
      .find((element) => element.dataset.eventId === anchor.eventId)
    if (!row) return null

    const viewportTop = container.getBoundingClientRect().top + container.clientTop
    const difference = row.getBoundingClientRect().top - viewportTop - anchor.offset
    if (Math.abs(difference) > 0.5) container.scrollTop += difference
    return difference
  }, [])

  useLayoutEffect(() => {
    if (restoreFrameRef.current != null) {
      cancelAnimationFrame(restoreFrameRef.current)
      restoreFrameRef.current = null
    }
    if (!restorePosition) return

    let anchor = restorePosition.anchor
    let targetEventId = anchor?.eventId ?? restorePosition.eventId
    const target = targetEventId
      ? allEvents.find((event) => event.id === targetEventId)
      : undefined
    if (target && !enabledKinds.has(target.kind)) {
      if (restorePosition.revealEventKind) {
        onEnsureEventKindEnabled(target.kind)
        return
      }
      anchor = undefined
      targetEventId = null
    }

    const index = targetEventId ? eventIndexById.get(targetEventId) : undefined
    if (restorePosition.scrollTop == null && index == null) {
      const acknowledgement = requestAnimationFrame(() => onRestorePositionApplied(restorePosition.key))
      return () => cancelAnimationFrame(acknowledgement)
    }

    let frame = 0
    let secondFrame = 0
    let attempts = 0
    let cancelled = false
    const scrollTop = restorePosition.scrollTop
    const restoreWhenReady = () => {
      if (cancelled) return
      const container = scrollContainerRef.current
      const virtuoso = virtuosoRef.current
      if (!container || !virtuoso) {
        attempts += 1
        if (attempts < 30) frame = requestAnimationFrame(restoreWhenReady)
        return
      }

      if (anchor && index != null) {
        virtuoso.scrollToIndex({ index, align: 'start', behavior: 'auto' })

        let frameCount = 0
        let stableFrames = 0
        const correctAfterMeasurement = () => {
          if (cancelled) return
          frameCount += 1
          const difference = correctAnchorOffset(anchor)
          stableFrames = difference != null && Math.abs(difference) <= 0.5 ? stableFrames + 1 : 0

          if (frameCount < 120 && (frameCount < 12 || stableFrames < 8)) {
            restoreFrameRef.current = requestAnimationFrame(correctAfterMeasurement)
          } else {
            restoreFrameRef.current = null
            onRestorePositionApplied(restorePosition.key)
          }
        }
        restoreFrameRef.current = requestAnimationFrame(correctAfterMeasurement)
      } else if (scrollTop != null) {
        const scrollToTop = scrollTop === 0 && restorePosition.eventId == null
        if (scrollToTop) virtuoso.scrollToIndex({ index: 0, align: 'start', behavior: 'auto' })
        container.scrollTop = scrollTop
        secondFrame = requestAnimationFrame(() => {
          if (cancelled) return
          container.scrollTop = scrollTop
          onRestorePositionApplied(restorePosition.key)
        })
      } else if (index != null) {
        virtuoso.scrollToIndex({ index, align: 'center', behavior: 'auto' })
        let stableFrames = 0
        let previousTop: number | null = null
        const acknowledgeAfterScroll = () => {
          if (cancelled) return
          const row = [...container.querySelectorAll<HTMLElement>('.event-row')]
            .find((element) => element.dataset.eventId === targetEventId)
          const top = row?.getBoundingClientRect().top ?? null
          stableFrames = top != null && previousTop != null && Math.abs(top - previousTop) <= 0.5
            ? stableFrames + 1
            : 0
          previousTop = top
          attempts += 1
          if (stableFrames >= 3 || attempts >= 120) {
            onRestorePositionApplied(restorePosition.key)
          } else {
            frame = requestAnimationFrame(acknowledgeAfterScroll)
          }
        }
        frame = requestAnimationFrame(acknowledgeAfterScroll)
      }
    }
    frame = requestAnimationFrame(restoreWhenReady)
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      cancelAnimationFrame(secondFrame)
      if (restoreFrameRef.current != null) {
        cancelAnimationFrame(restoreFrameRef.current)
        restoreFrameRef.current = null
      }
    }
  }, [allEvents, correctAnchorOffset, enabledKinds, eventIndexById, onEnsureEventKindEnabled, onRestorePositionApplied, restorePosition])

  return (
    <section className="timeline-panel" aria-label={t.timeline.ariaLabel}>
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{focusedAnnouncement}</div>
      <div className="visually-hidden" id="timeline-keyboard-help">{t.timeline.keyboardInstructions}</div>
      <div className="filter-bar">
        <div className="filter-options" role="group" aria-label={t.timeline.filterLabel}>
          {allEventKinds.map((kind) => {
            const FilterIcon = kindMeta[kind].icon
            return (
              <label key={kind} style={{ '--filter-color': kindMeta[kind].color } as React.CSSProperties}>
                <input type="checkbox" checked={enabledKinds.has(kind)} onChange={() => onToggleKind(kind)} />
                <FilterIcon className="filter-kind-icon" size={14} aria-hidden="true" />
                {t.timeline.kinds[kind]}
              </label>
            )
          })}
        </div>
        <button
          type="button"
          className={`filter-select-all${allSelected ? ' is-all-selected' : ''}`}
          onClick={onToggleAllKinds}
          title={allSelected ? t.timeline.deselectAllTitle : t.timeline.selectAllTitle}
        >
          {allSelected ? <Square size={16} /> : <CheckCheck size={16} />}
          {allSelected ? t.timeline.deselectAll : t.timeline.selectAll}
        </button>
      </div>

      <div className="branch-bar">
        <label htmlFor="branch-select">{t.timeline.branchLabel}</label>
        <select id="branch-select" value={selectedLeafId ?? ''} onChange={(event) => onSelectBranch(event.target.value)}>
          {session.branches.map((branch) => (
            <option key={branch.leafId} value={branch.leafId}>
              {branch.labelSource === 'generated' ? localizeTitle(branch.label) : branch.label}
            </option>
          ))}
        </select>
        <span>{t.timeline.visibleEvents(visibleEventCount)}</span>
        {contextSummary ? <span className="context-summary" title={contextSummary}>{contextSummary}</span> : null}
      </div>

      {session.warnings.length > 0 && (
        <details className="warning-strip">
          <summary><AlertTriangle size={16} />{t.timeline.warningsSummary(session.warnings.length)}<ChevronDown size={16} /></summary>
          <ul>
            {session.warnings.map((warning, index) => <li key={`${warning.code}-${warning.line ?? index}`}>{warning.message}</li>)}
          </ul>
        </details>
      )}

      {turns.length === 0 ? (
        <div className="timeline-empty">
          <Cog size={25} />
          <p>{enabledKinds.size === 0 ? t.timeline.emptyNoKinds : t.timeline.emptyNoEvents}</p>
        </div>
      ) : (
        <GroupedVirtuoso
          ref={virtuosoRef}
          className="timeline-scroll"
          role="grid"
          aria-label={t.timeline.ariaLabel}
          aria-describedby="timeline-keyboard-help"
          aria-activedescendant={activeDescendant}
          tabIndex={0}
          onFocus={onTimelineFocus}
          onKeyDown={onTimelineKeyDown}
          style={{ flex: '1 1 0', minHeight: 0 }}
          components={timelineComponents}
          groupCounts={groupCounts}
          defaultItemHeight={68}
          overscan={{ main: 300, reverse: 300 }}
          rangeChanged={onRangeChanged}
          scrollerRef={setScrollContainer}
          computeItemKey={timelineItemKey}
          groupContent={(groupIndex) => {
            const turn = turns[groupIndex]
            if (!turn) return null
            return (
              <header role="row">
                <span role="gridcell">{localizeTitle(turn.label)}</span>
                <span role="gridcell">{t.timeline.turnEvents(turn.events.length)}</span>
                {turn.contextExcludedCount ? (
                  <span role="gridcell" className="turn-context-note">{t.timeline.turnContextExcluded(turn.contextExcludedCount)}</span>
                ) : null}
              </header>
            )
          }}
          itemContent={(index) => {
            const item = timelineItems[index]
            if (!item) return null
            return (
              <EventRow
                event={item.event}
                index={index}
                eventCount={timelineItems.length}
                turnId={item.turnId}
                selected={selectedEventId === item.event.id}
                focused={focusedEventId === item.event.id}
                causal={causalLayout.byEventId.get(item.event.id) ?? { segments: [] }}
                maxLanes={causalLayout.maxLanes}
                {...(highlightedCallId !== undefined ? { highlightedCallId } : {})}
                mutedCallIds={mutedCallIds}
                clockLabel={clockLabels.get(item.event.id) ?? ''}
                {...(item.llmOutputBoundary ? { llmOutputBoundary: item.llmOutputBoundary } : {})}
                onSelectEvent={stableSelectEvent}
                onFocusEvent={onFocusEvent}
                {...(onOpenSubagent ? { onOpenSubagent: stableOpenSubagent } : {})}
              />
            )
          }}
        />
      )}
    </section>
  )
})
