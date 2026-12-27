import { memo, useContext, useEffect, useRef, useState, type CSSProperties } from 'react'
import { clsx } from 'clsx'

import { ActivityTimestamp } from '@/components/activity-timestamp'
import { Button } from '@/components/button'
import { CopyButton } from '@/components/copy-button'
import { Dropdown } from '@/components/dropdown'
import { Icon } from '@/components/icon'
import { ScrollContainer } from '@/components/scroll-container'
import { Tooltip } from '@/components/tooltip'
import {
  ConversationDetailsContext, GuidedConversation, StartSessionFromAnswer, usePreviousTurnContext
} from '@/data/conversation-details'
import { readTurnContextTokens, type TurnContextTokens } from '../../../../../server/src/core/llm-manager/llm-usage/context-usage'
import type { ConversationMetrics } from '@/data/conversation'

import './message-metadata.sass'

const TOKEN_FORMATTER = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0
})
const RATE_FORMATTER = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})
const PERCENT_FORMATTER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const SIGNED_TOKEN_FORMATTER = new Intl.NumberFormat(undefined, { signDisplay: 'exceptZero' })
const METRIC_ROW_HEIGHT_PX = 40
const METRICS_CHROME_HEIGHT_PX = 10
const METRICS_WIDTH_PX = 340
const TURN_OPTIONS_WIDTH_PX = 280

interface MetricRow {
  label: string
  value: string
  icon: string
}

interface MessageMetadataProps {
  role: 'owner' | 'leon'
  active?: boolean | undefined
  text: string
  timestamp?: number | undefined
  metrics?: ConversationMetrics | undefined
}

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

// Missing provider accounting is unknown, not zero; cache coverage describes
// observed calls rather than promising that every request reported its usage.
function getMetricRows(metrics: ConversationMetrics, context: TurnContextTokens): MetricRow[] {
  const rows: MetricRow[] = []
  const counts = [
    ['in', metrics.inputTokens],
    ['out', metrics.outputTokens],
    ['total', metrics.totalTokens]
  ] as const
  const tokenCounts: string[] = []

  for (const [label, value] of counts) {
    if (isCount(value)) {
      tokenCounts.push(`${TOKEN_FORMATTER.format(value)} ${label}`)
    }
  }

  if (tokenCounts.length) {
    rows.push({
      label: 'Tokens',
      value: tokenCounts.join(' · '),
      icon: 'copper-coin-line'
    })
  }

  const accounting = metrics.usageAccounting

  if (
    isCount(accounting?.cachedInputTokens) &&
    isCount(accounting?.cacheReadCompletionCount) &&
    accounting.cacheReadCompletionCount > 0
  ) {
    const complete = accounting.cacheReadCompletionCount === metrics.completionCount &&
      isCount(metrics.inputTokens) && metrics.inputTokens > 0
    const coverage = complete
      ? `${PERCENT_FORMATTER.format(100 * accounting.cachedInputTokens / metrics.inputTokens!)}%`
      : 'partial'
    rows.push({
      label: 'Cached input tokens',
      value: `${TOKEN_FORMATTER.format(accounting.cachedInputTokens)} (${coverage})`,
      icon: 'database-line'
    })
  }

  const speed = isCount(metrics.tokensPerSecond) && metrics.tokensPerSecond > 0
    ? metrics.tokensPerSecond
    : metrics.averagedPhaseTokensPerSecond

  if (isCount(speed) && speed > 0) {
    rows.push({
      label: 'Tokens per second',
      value: RATE_FORMATTER.format(speed),
      icon: 'flashlight-line'
    })
  }

  const tokens = context.retained ?? context.atAnswer
  let value = 'Unavailable'
  if (tokens !== undefined) {
    const estimate = `~${TOKEN_FORMATTER.format(tokens)}`
    value = `${estimate} tokens`
    const recordedWindow = metrics.contextWindowTokens
    const hasRecordedWindow = isCount(recordedWindow) && recordedWindow > 0
    const window = hasRecordedWindow ? recordedWindow : metrics.codexDefaultContextWindowTokens

    if (isCount(window) && window > 0) {
      const percent = PERCENT_FORMATTER.format(100 * tokens / window)
      value = `${estimate} / ${TOKEN_FORMATTER.format(window)} (${percent}%)`
    }
  }
  rows.push({ label: 'Session context', value, icon: 'database-2-line' })

  return rows
}

function MessageInfo({ rows, context, open }: { rows: MetricRow[], context: TurnContextTokens, open: boolean }) {
  const hasContext = context.retained !== undefined || context.atAnswer !== undefined
  const baseline = usePreviousTurnContext(open && hasContext)
  const previous = baseline.data?.previous
  // Use the answer-time estimate on both sides of the first retained snapshot.
  const retained = context.retained !== undefined && previous?.retained !== undefined
  const currentTokens = retained ? context.retained : context.atAnswer
  const previousTokens = retained ? previous?.retained : previous?.atAnswer
  const change: MetricRow = {
    label: 'Change from previous turn',
    value: 'Unavailable',
    icon: 'swap-line'
  }
  if (currentTokens !== undefined && previousTokens !== undefined) {
    change.value = `${SIGNED_TOKEN_FORMATTER.format(currentTokens - previousTokens)} tokens`
  } else if (baseline.isLoading) {
    change.value = 'Loading…'
  } else if (previous === null) {
    change.value = '-'
  }

  const viewport = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // Read-only popovers still need a keyboard destination for scrolling and Escape.
    if (open && document.activeElement?.matches(':focus-visible')) {
      viewport.current?.focus({ preventScroll: true })
    }
  }, [open])

  return (
    <ScrollContainer
      className="message-info"
      scrollRef={viewport}
      tabIndex={0}
      aria-label="Token metrics"
      style={{ '--message-info-row-height': `${METRIC_ROW_HEIGHT_PX}px` } as CSSProperties}
    >
      <dl className="message-info-list">
        {[...rows, change].map((row) => (
          <div className="message-info-row" key={row.label}>
            <dt><Icon name={row.icon} />{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </ScrollContainer>
  )
}

/**
 * Reveals message-only copy and recorded metadata without changing feed geometry.
 */
export const MessageMetadata = memo(function MessageMetadata({
  role,
  active,
  text,
  timestamp,
  metrics
}: MessageMetadataProps) {
  const details = useContext(ConversationDetailsContext)
  const startSession = useContext(StartSessionFromAnswer)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const context = readTurnContextTokens(metrics ?? {})
  const showInfo = !useContext(GuidedConversation) && role === 'leon'
  const rows = showInfo ? getMetricRows(metrics ?? {}, context) : []
  const date = <ActivityTimestamp timestamp={timestamp} />

  return (
    <div
      className={clsx('message-metadata', `message-metadata-${role}`, {
        'message-metadata-open': infoOpen || optionsOpen
      })}
      role="group"
      aria-label={role === 'owner' ? 'Owner message actions' : 'Answer actions'}
    >
      {role === 'owner' && date}
      <CopyButton text={text} label="Copy message" tooltipPosition="top" tone="muted" />
      {showInfo && (
        <Dropdown
          open={infoOpen}
          onOpenChange={setInfoOpen}
          preferredPlacement="top"
          contentLabel="Turn info"
          className="message-info-dropdown"
          width={METRICS_WIDTH_PX}
          height={(rows.length + 1) * METRIC_ROW_HEIGHT_PX + METRICS_CHROME_HEIGHT_PX}
          content={(_close, open) => <MessageInfo rows={rows} context={context} open={open} />}
        >
          {(open, contentId) => (
            <Tooltip message="Turn info" position="top" disabled={open} blurOnClick={false}>
              <Button
                iconName="information"
                tone="muted"
                ariaLabel="Turn info"
                ariaExpanded={open}
                ariaControls={open ? contentId : undefined}
                ariaHasPopup="dialog"
              />
            </Tooltip>
          )}
        </Dropdown>
      )}
      {showInfo && !active && details && startSession && (
        <Dropdown
          open={optionsOpen}
          onOpenChange={setOptionsOpen}
          preferredPlacement="top"
          width={TURN_OPTIONS_WIDTH_PX}
          items={[{
            iconName: 'git-branch',
            label: 'Start new session from here',
            onSelect: () => startSession(details.messageId)
          }]}
        >
          {(open, contentId) => (
            <Button
              iconName="more"
              tone="muted"
              tooltipMessage="More"
              tooltipPosition="top"
              ariaExpanded={open}
              ariaControls={open ? contentId : undefined}
              ariaHasPopup="menu"
            />
          )}
        </Dropdown>
      )}
      {role === 'leon' && date}
    </div>
  )
})
