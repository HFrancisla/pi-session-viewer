import {
  ChevronDown,
  CornerDownRight,
  Info,
  LocateFixed,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { formatClock, formatDateTime, formatDuration } from '../../core/format'
import { computeLineDiff, formatDiffLineTooltip } from '../../core/prompt-diff'
import { diffToolDefinitions, type ToolDefinitionChange } from '../../core/tool-definition-diff'
import type { ToolDeclarationWithSource, TimelineEvent } from '../../core/types'
import { getToolProvenanceLabel, resolveToolProvenance, sanitizeToolForApi } from '../../core/tool-provenance'
import { PromptDiffView } from './PromptDiffView'
import { useI18n } from '../i18n'
import { CopyButton } from './CopyButton'
import { IconButton } from './IconButton'
import { PanelHeader } from './PanelHeader'
import { TabList, type TabOption } from './TabList'

interface InspectorProps {
  cwd?: string
  event: TimelineEvent | null
  onJumpToEvent: () => void
  /** Jumps the timeline to an entry this event is linked to by a context edit. */
  onJumpToEntry?: (entryId: string) => void
}

type InspectorTab = 'overview' | 'content' | 'composition' | 'diff' | 'raw'

/**
 * Jump to the other end of a context edit. The action lives here rather than on
 * the timeline row, because the row itself is a button and interactive controls
 * must not nest inside it.
 */
function ContextJumpButton({ entryId, label, disabled, onJump }: {
  entryId: string
  label: string
  disabled?: boolean
  onJump?: (entryId: string) => void
}) {
  if (!onJump) return null
  return (
    <button
      type="button"
      className="inspector-action-btn"
      disabled={disabled}
      title={label}
      aria-label={label}
      onClick={() => onJump(entryId)}
    >
      <CornerDownRight size={16} />
      <span>{label}</span>
    </button>
  )
}

function InspectorSection({ title, meta, titleHint, children }: {
  title: ReactNode
  meta?: ReactNode
  titleHint?: string
  children: ReactNode
}) {
  return (
    <details className="inspector-section">
      <summary className="inspector-section-header" title={titleHint}>
        <ChevronDown size={14} className="inspector-section-arrow" aria-hidden="true" />
        <span className="inspector-section-title">{title}</span>
        {meta != null && <span className="inspector-section-meta">{meta}</span>}
      </summary>
      {children}
    </details>
  )
}

function ToolDefinitionsView({ tools }: { tools: ToolDeclarationWithSource[] }) {
  const { t } = useI18n()

  return (
    <div className="tool-definitions-view">
      {tools.map((tool) => {
        const apiTool = sanitizeToolForApi(tool)
        const toolJson = JSON.stringify(apiTool, null, 2)
        const toolChars = toolJson.length
        const provenance = resolveToolProvenance(tool)
        const badgeLabel = getToolProvenanceLabel(provenance, t.inspector.toolProvenance)

        return (
          <InspectorSection
            key={tool.name}
            {...(provenance.displayPath !== undefined ? { titleHint: provenance.displayPath } : {})}
            title={(
              <>
                <code>{tool.name}</code>
                <span className={`tool-source-badge tool-source-badge--${provenance.kind}`}>
                  {badgeLabel}
                </span>
              </>
            )}
            meta={t.common.chars(toolChars)}
          >
            <div className="content-body-wrap event--tool-definitions">
              <pre>{toolJson}</pre>
            </div>
          </InspectorSection>
        )
      })}
    </div>
  )
}

function toolChangeLines(change: ToolDefinitionChange) {
  if (change.type === 'added') {
    return JSON.stringify(change.current, null, 2).split('\n').map(text => ({ type: 'added' as const, text }))
  }
  if (change.type === 'removed') {
    return JSON.stringify(change.previous, null, 2).split('\n').map(text => ({ type: 'removed' as const, text }))
  }
  return computeLineDiff(
    JSON.stringify(change.previous, null, 2),
    JSON.stringify(change.current, null, 2),
  ).lines
}

function ToolDefinitionsDiffView({ event }: { event: TimelineEvent }) {
  const { t } = useI18n()
  const current = event.effectiveState?.tools?.tools
  const previous = event.effectiveState?.previousTools?.tools
  if (!current || !previous) return null

  const changes = diffToolDefinitions(previous, current)
  const added = changes.filter(change => change.type === 'added').length
  const removed = changes.filter(change => change.type === 'removed').length
  const changed = changes.filter(change => change.type === 'changed').length
  const diffText = changes.flatMap(change => [
    `${change.type === 'added' ? '+' : change.type === 'removed' ? '-' : '~'} ${change.name}`,
    ...toolChangeLines(change).map(line => `${line.type === 'added' ? '+ ' : line.type === 'removed' ? '- ' : '  '}${line.text}`),
  ]).join('\n')

  return (
    <div className="content-view diff-view tool-diff-view">
      <div className="content-header-toolbar">
        <div className="prompt-diff-badges">
          <span className={`diff-count-badge is-added${added === 0 ? ' is-dim' : ''}`} title={t.inspector.diff.addedTools(added)}>+{added}</span>
          <span className={`diff-count-badge is-removed${removed === 0 ? ' is-dim' : ''}`} title={t.inspector.diff.removedTools(removed)}>-{removed}</span>
          <span className={`diff-count-badge is-changed${changed === 0 ? ' is-dim' : ''}`} title={t.inspector.diff.changedTools(changed)}>~{changed}</span>
        </div>
        <CopyButton text={diffText} label={t.inspector.diff.copyDiff} disabled={changes.length === 0} />
      </div>
      {changes.length === 0 ? (
        <div className="prompt-diff-empty">
          <Info size={20} />
          <p>{t.inspector.diff.noChanges}</p>
        </div>
      ) : (
        <div className="tool-definition-diff-list">
          {changes.map(change => {
            const label = change.type === 'added'
              ? t.inspector.diff.toolAdded
              : change.type === 'removed'
                ? t.inspector.diff.toolRemoved
                : t.inspector.diff.toolChanged
            const symbol = change.type === 'added' ? '+' : change.type === 'removed' ? '-' : '~'
            return (
              <InspectorSection
                key={`${change.type}:${change.name}`}
                title={<><span className={`tool-diff-symbol is-${change.type}`}>{symbol}</span><code>{change.name}</code></>}
                meta={label}
              >
                <div className="diff-table">
                  {toolChangeLines(change).map((line, index) => (
                    <div
                      key={index}
                      className={`diff-row diff-row--${line.type}`}
                      title={formatDiffLineTooltip(line, {
                        current: t.inspector.diff.currentSuffix,
                        baseline: t.inspector.diff.baselineSuffix,
                      })}
                    >
                      <span className="diff-sign" aria-hidden="true">
                        {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                      </span>
                      <span className="diff-content">{line.text || ' '}</span>
                    </div>
                  ))}
                </div>
              </InspectorSection>
            )
          })}
        </div>
      )}
    </div>
  )
}

// 原生分区标题直接使用分区名；基础模板没有外层标签，因此保留语义名称。
function promptSectionTitle(name: string, localizeTitle: (title: string) => string): string {
  return name === 'preamble' ? localizeTitle('Base Template') : name
}


function PromptCompositionView({ event }: { event: TimelineEvent }) {
  const { t, localizeTitle } = useI18n()
  const labels = t.inspector.state
  const effective = event.effectiveState?.prompt
  const items = (effective?.composition ?? []).flatMap((part, index) => {
    if (part.kind === 'section') {
      return [{
        id: `section:${part.instructionIndex}:${part.name}:${index}`,
        title: promptSectionTitle(part.name, localizeTitle),
        content: part.content,
        hint: part.name,
      }]
    }
    if (part.text.trim().length === 0) return []
    return [{
      id: `instruction:${part.instructionIndex}:${index}`,
      title: part.role === 'developer' ? labels.developerInstruction : labels.systemInstruction,
      content: part.text,
      hint: effective?.source === 'native-fallback' ? labels.nativeFallbackNote : labels.requestInstructionNote,
    }]
  })

  if (items.length === 0) {
    const empty = effective
      ? (effective.text === '' ? labels.emptyPrompt : effective.text)
      : labels.unknown
    return (
      <div className="prompt-composition">
        <div className="content-body-wrap event--system-prompt">
          <pre>{empty}</pre>
        </div>
      </div>
    )
  }

  return (
    <div className="prompt-composition">
      {items.map((item) => (
        <InspectorSection
          key={item.id}
          title={item.title}
          titleHint={item.hint}
          meta={t.common.chars(item.content.length)}
        >
          <div className="content-body-wrap event--system-prompt">
            <pre>{item.content === '' ? labels.emptyPrompt : item.content}</pre>
          </div>
        </InspectorSection>
      ))}
    </div>
  )
}

function NativeFallbackNotice({ event }: { event: TimelineEvent }) {
  const { t } = useI18n()
  const source = event.kind === 'system-prompt'
    ? event.effectiveState?.prompt?.source
    : event.kind === 'tool-definitions'
      ? event.effectiveState?.tools?.source
      : undefined
  if (source !== 'native-fallback') return null
  return (
    <div className="native-fallback-notice" role="note">
      <Info size={16} aria-hidden="true" />
      <span>{t.inspector.state.nativeFallbackNote}</span>
    </div>
  )
}

function EventOverview({ event }: { event: TimelineEvent }) {
  const { t, localizeTitle } = useI18n()
  const totalChars = event.content?.length ?? 0
  const estimatedTokens = Math.ceil(totalChars / 4)
  const isToolDef = event.kind === 'tool-definitions'
  const usage = event.usage
  const model = event.model
  const callProvenance = event.toolName ? resolveToolProvenance(event.toolDefinition, event.toolName) : undefined
  const callBadgeLabel = callProvenance ? getToolProvenanceLabel(callProvenance, t.inspector.toolProvenance) : ''

  return (
    <div className="inspector-overview">
      <div className="overview-section">
        <div className="overview-section-title">{t.inspector.sections.basicInfo}</div>
        <dl className="event-facts">
          <div><dt>{t.inspector.facts.eventType}</dt><dd><span className="overview-kind-badge">{localizeTitle(event.title)}</span></dd></div>
          <div><dt>{t.inspector.facts.timestamp}</dt><dd title={event.timestamp ? formatDateTime(event.timestamp) : undefined}>{formatClock(event.timestamp)}</dd></div>
          {event.gapMs != null && <div><dt>{t.inspector.facts.relativeGap}</dt><dd>+{formatDuration(event.gapMs)}</dd></div>}
          {event.durationMs != null && <div><dt>{t.inspector.facts.duration}</dt><dd>{formatDuration(event.durationMs)}</dd></div>}
          <div><dt>{t.inspector.facts.entryId}</dt><dd className="break-value"><code>{event.entryId}</code></dd></div>
        </dl>
      </div>

      <div className="overview-section">
        <div className="overview-section-title">{t.inspector.sections.specs}</div>
        <dl className="event-facts">
          {isToolDef ? (
            <>
              <div><dt>{t.inspector.facts.mountedTools}</dt><dd>{t.inspector.facts.mountedToolsCount(event.toolDefinitions?.length ?? 0)}</dd></div>
              <div><dt>{t.inspector.facts.schemaSize}</dt><dd>{t.common.chars(totalChars)}</dd></div>
              <div><dt>{t.inspector.facts.estimatedTokens}</dt><dd>{t.common.tokens(estimatedTokens)}</dd></div>
            </>
          ) : (
            <>
              <div><dt>{t.inspector.facts.contentLength}</dt><dd>{t.common.chars(totalChars)}</dd></div>
              {usage ? (
                <>
                  <div><dt>{t.inspector.facts.recordedUsageTokens}</dt><dd>{t.common.tokens(usage.totalTokens)}</dd></div>
                  <div><dt>{t.inspector.facts.recordedCost}</dt><dd>${usage.cost.total.toFixed(6)}</dd></div>
                </>
              ) : (
                <div><dt>{t.inspector.facts.estimatedTokens}</dt><dd>{t.common.tokens(estimatedTokens)}</dd></div>
              )}
            </>
          )}
        </dl>
      </div>

      {(event.toolName || event.toolCallId || event.kind === 'tool-result' || model) && (
        <div className="overview-section">
          <div className="overview-section-title">{t.inspector.sections.trace}</div>
          <dl className="event-facts">
            {model && (
              <div>
                <dt>{t.inspector.facts.model}</dt>
                <dd>{model.provider ?? t.inspector.facts.unknownProvider} / {model.id ?? t.inspector.facts.unknownModel}</dd>
              </div>
            )}
            {event.toolName && (
              <div>
                <dt>{t.inspector.facts.toolName}</dt>
                <dd className="tool-name-fact">
                  <code>{event.toolName}</code>
                  {callProvenance && (
                    <span
                      className={`tool-source-badge tool-source-badge--${callProvenance.kind}`}
                      title={callProvenance.displayPath ?? undefined}
                    >
                      {callBadgeLabel}
                    </span>
                  )}
                </dd>
              </div>
            )}
            {event.toolCallId && <div><dt>{t.inspector.facts.callId}</dt><dd className="break-value"><code>{event.toolCallId}</code></dd></div>}
            {event.kind === 'tool-result' && (
              <div>
                <dt>{t.inspector.facts.executionStatus}</dt>
                <dd className={event.isError ? 'status-error' : 'status-success'}>
                  {event.isError ? t.inspector.facts.statusFailure : t.inspector.facts.statusSuccess}
                </dd>
              </div>
            )}
            {event.pairedEventId && <div><dt>{t.inspector.facts.toolPairing}</dt><dd className="status-success">{t.inspector.facts.pairedSuccess}</dd></div>}
          </dl>
        </div>
      )}

    </div>
  )
}

function EventContentView({ event, onJumpToEntry }: { event: TimelineEvent; onJumpToEntry?: (entryId: string) => void }) {
  const { t } = useI18n()
  const content = event.content ?? ''
  const totalChars = content.length
  const visibleContent = content || (event.kind === 'system-prompt' ? t.inspector.state.emptyPrompt : t.inspector.views.noContent)

  return (
    <div className="content-view">
      <div className="content-header-toolbar">
        <span className="content-header-tokens">
          {t.common.chars(totalChars)}
        </span>
        {event.contextEdit && (
          <ContextJumpButton
            entryId={event.contextEdit.targetEntryId}
            label={t.timeline.jumpToTarget}
            disabled={!event.contextEdit.targetOnBranch}
            {...(onJumpToEntry ? { onJump: onJumpToEntry } : {})}
          />
        )}
        {event.contextExclusion?.editId && (
          <ContextJumpButton
            entryId={event.contextExclusion.editId}
            label={t.timeline.jumpToRemovingEdit}
            {...(onJumpToEntry ? { onJump: onJumpToEntry } : {})}
          />
        )}
        <CopyButton text={content} />
      </div>

      <div
        className={`content-body-wrap event--${event.kind}${event.isError ? ' is-error' : ''}`}
      >
        <pre>{visibleContent}</pre>
      </div>
    </div>
  )
}

function EventRawView({ event }: { event: TimelineEvent }) {
  const { t } = useI18n()
  const rawText = JSON.stringify(event.raw, null, 2)

  return (
    <div className="content-view raw-view">
      <div className="content-header-toolbar">
        <span className="content-header-tokens">
          ID: <code>{event.entryId}</code>
        </span>
        <CopyButton text={rawText} />
      </div>

      <div
        className={`content-body-wrap event--${event.kind}${event.isError ? ' is-error' : ''}`}
      >
        <pre>{rawText || t.inspector.views.noRaw}</pre>
      </div>
    </div>
  )
}

export function Inspector({ event, cwd, onJumpToEvent, onJumpToEntry }: InspectorProps) {
  const { t, localizeTitle } = useI18n()
  const [tab, setTab] = useState<InspectorTab>('content')
  const tools = event?.toolDefinitions ?? []
  const isSystemPrompt = event?.kind === 'system-prompt'
  const hasResolvedSystemPrompt = isSystemPrompt && Boolean(event?.effectiveState?.prompt)
  const hasComposition = isSystemPrompt
  const isToolDef = event?.kind === 'tool-definitions'
  const hasToolDiff = isToolDef && Boolean(event?.effectiveState?.tools && event?.effectiveState?.previousTools)
  const tabs: TabOption<InspectorTab>[] = [
    { value: 'overview', label: t.inspector.tabs.overview },
    ...(hasComposition ? [{ value: 'composition' as const, label: t.inspector.tabs.composition }] : []),
    { value: 'content', label: t.inspector.tabs.content },
    ...(hasResolvedSystemPrompt || hasToolDiff ? [{ value: 'diff' as const, label: t.inspector.tabs.diff }] : []),
    { value: 'raw', label: t.inspector.tabs.raw },
  ]
  const activeTab = tabs.some((item) => item.value === tab) ? tab : 'content'

  return (
    <aside
      className="inspector"
      aria-label={t.inspector.heading}
    >
      <PanelHeader
        className="inspector-heading"
        title={t.inspector.heading}
        subtitle={event ? localizeTitle(event.title) : t.inspector.selectEvent}
        action={event ? <IconButton icon={LocateFixed} label={t.inspector.jumpToEvent} onClick={onJumpToEvent} /> : undefined}
      />

      {!event ? (
        <div className="inspector-empty">
          <Info size={24} />
          <p>{t.inspector.emptyHint}</p>
        </div>
      ) : (
        <>
          <TabList items={tabs} value={activeTab} onChange={setTab} label={t.inspector.heading} idPrefix="inspector-tab" panelId="inspector-tabpanel" />

          <div className="inspector-body" role="tabpanel" id="inspector-tabpanel" aria-labelledby={`inspector-tab-${activeTab}`} tabIndex={0}>
            <NativeFallbackNotice event={event} />
            {activeTab === 'overview' ? (
              <EventOverview event={event} />
            ) : activeTab === 'composition' && event ? (
              <PromptCompositionView key={event.id} event={event} />
            ) : activeTab === 'diff' && event ? (
              isToolDef
                ? <ToolDefinitionsDiffView key={event.id} event={event} />
                : <PromptDiffView key={event.id} event={event} {...(cwd !== undefined ? { cwd } : {})} />
            ) : activeTab === 'raw' ? (
              <EventRawView event={event} />
            ) : isToolDef ? (
              <>{tools.length ? <ToolDefinitionsView tools={tools} /> : <div className="content-body-wrap event--tool-definitions"><pre>{t.inspector.state.noTools}</pre></div>}</>
            ) : (
              <EventContentView event={event} {...(onJumpToEntry ? { onJumpToEntry } : {})} />
            )}
          </div>
        </>
      )}
    </aside>
  )
}
