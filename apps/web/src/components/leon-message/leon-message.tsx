import { Icon, PULSE_ICON_NAME } from '@/components/icon'
import { MemoryDetails } from '@/components/activity-details/memory-details'
import { clsx } from 'clsx'
import { lazy, memo, Suspense, type ReactNode } from 'react'
import { Loader } from '@/components/loader'

import type {
  FeedPlanActivity,
  FeedToolCall,
  FeedToolsActivity,
  LeonFeedActivity,
  LeonFeedEntry
} from '@/data/feed'
import { FeedTurnStatus, hasActiveActivityPreparation, isToolCallVisible } from '@/data/feed'
import { getProcessingLabel } from '@/data/activity-labels'
import { DurationFormat, formatToolDuration } from '@/utils/format-tool-duration'
import { BonusResponse } from '@/components/bonus-response'
import { FinalAnswer } from '@/components/final-answer'
import { SkillDetails } from '@/components/activity-details/skill-details'
import { ProcessGroup } from '@/components/process-group'
import { MarkdownContent } from '@/components/markdown-content'
import { TaskList } from '@/components/task-list'
import { ThinkingMessage } from '@/components/thinking-message'
import { ToolCallList } from '@/components/tool-call-list'
import { ToolPreparation } from '@/components/tool-call/tool-preparation'
import { WorkingMessage } from '@/components/working-message'
import { ActivityTimestamp } from '@/components/activity-timestamp'
import { isDesktopClient } from '@/data/turn-client'
import { ComputerUsePermission, MacPermissionStatus } from '@/components/desktop-setup/computer-use-permission'
import { useActivityNodeEntrance } from '@/hooks/use-activity-node-entrance'
import { PreparationStatus, PreparationWidget } from '../../../../../aurora/src/v2/widgets/preparation'
import { TurnPhase } from '../../../../../server/src/core/turn-lifecycle/observability/timing-contract'

import './leon-message.sass'

const ConnectionSetupCard = lazy(() => import('@/components/connection-setup/connection-setup'))
const BrowserUsePermission = lazy(() => import('@/components/desktop-setup/browser-use-permission'))

interface LeonMessageProps {
  entry: LeonFeedEntry
}

interface ExecutionActivityProps {
  activity: FeedPlanActivity | FeedToolsActivity
  isCurrent: boolean
  isWaiting: boolean
}

/**
 * Sums recorded execution time without including gaps between tool calls.
 * This is cumulative work, not wall-clock time when calls run concurrently.
 * Incomplete timing cannot reliably describe the whole group.
 */
function getToolGroupDuration(toolCalls: FeedToolCall[]): number | undefined {
  let duration = 0

  for (const call of toolCalls) {
    if (
      call.durationMs === undefined || !Number.isFinite(call.durationMs) || call.durationMs < 0
    ) {
      return undefined
    }

    duration += call.durationMs
  }

  return toolCalls.length > 0 && Number.isFinite(duration) ? duration : undefined
}

function ExecutionActivity({ activity, isCurrent, isWaiting }: ExecutionActivityProps) {
  if (activity.type === 'plan') {
    const planDuration = formatToolDuration(activity.durationMs, DurationFormat.Compact)
    const planIsActive = activity.steps.some((step) =>
      step.status === 'in_progress' || step.status === 'pending'
    )

    return (
      <div className="leon-message-execution">
        <ProcessGroup
          active={planIsActive}
          animationId={activity.id}
          defaultExpanded={planIsActive || hasActiveActivityPreparation(activity)}
          activeLabel="Executing plan..."
          ariaLabel="Leon’s execution plan"
          className="activity-timeline-parent"
          completedLabel={(activity.complete ?? activity.steps.every((step) => step.status === 'completed'))
            ? `Completed plan${planDuration ? ` for ${planDuration}` : ''}` : 'Execution plan'}
          indicator={<Icon name="map-2-line" />}
        >
          <TaskList
            planId={activity.id}
            steps={activity.steps}
            renderStepActivities={(step) => renderActivities(
              step.activities ?? [],
              isCurrent && step.status === 'in_progress',
              isWaiting
            )}
          />
        </ProcessGroup>
      </div>
    )
  }

  const toolsAreActive = activity.toolCalls.some((toolCall) =>
    toolCall.status === 'preparing' || toolCall.status === 'running'
  )
  const toolsAreRunning = activity.toolCalls.some((toolCall) =>
    toolCall.status === 'running'
  )
  const hasVisibleToolCalls = activity.toolCalls.some(isToolCallVisible)
  const toolCount = activity.toolCalls.length
  const preparingTool = !hasVisibleToolCalls && toolCount === 1 ? activity.toolCalls[0]?.toolName : undefined
  const preparationLabel = preparingTool ? `Preparing ${preparingTool}...` : 'Preparing tool calls...'
  const duration = formatToolDuration(getToolGroupDuration(activity.toolCalls), DurationFormat.Compact)

  return (
    <div className="leon-message-execution">
      <ProcessGroup
        active={toolsAreActive}
        animationId={activity.id}
        animateWhileActive={!hasVisibleToolCalls}
        activeLabel={toolsAreRunning ? 'Using tools...' : preparationLabel}
        ariaLabel="Leon’s tool usage"
        className="activity-timeline-parent"
        completedLabel={`Used ${toolCount} ${
          toolCount === 1 ? 'tool' : 'tools'
        }${duration ? ` for ${duration}` : ''}`}
        retainExpansion={isWaiting}
        indicator={(
          <Icon name="pencil-ruler-2-line" />
        )}
      >
        {hasVisibleToolCalls ? <ToolCallList toolCalls={activity.toolCalls} /> : undefined}
      </ProcessGroup>
    </div>
  )
}

function ActivitySummary({ animationId, children }: { animationId: string, children: ReactNode }) {
  const shouldAnimate = useActivityNodeEntrance(animationId)

  return (
    <div className={clsx('leon-message-summary', { 'activity-node-enter': shouldAnimate })}>
      {children}
    </div>
  )
}

/**
 * Keeps the current tool disclosure mounted while Leon prepares the next call.
 */
function renderActivities(activities: LeonFeedActivity[], isLive: boolean, waitingAfterScope = false) {
  const last = activities.at(-1)
  const activeRequest = last?.type === 'processing'
    ? last.requests?.findLast((request) => request.isActive)
    : undefined
  const hasWorkingStatus = last?.type === 'working' || last?.type === 'prefill' ||
    activeRequest?.retainsToolGroup === true
  const current = isLive ? activities.at(hasWorkingStatus ? -2 : -1) : undefined

  return activities.map((activity) => renderActivity(
    activity,
    activity === current,
    activity === current && (hasWorkingStatus || waitingAfterScope)
  ))
}

function renderActivity(activity: LeonFeedActivity, isCurrent: boolean, isWaiting: boolean) {
  if (activity.type === 'compaction') {
    const duration = formatToolDuration(activity.durationMs, DurationFormat.Compact)
    const completed = activity.status === 'completed'

    return (
      <ProcessGroup
        key={activity.id}
        active={activity.status === 'in_progress'}
        animationId={activity.id}
        animateWhileActive
        activeLabel="Compacting history..."
        ariaLabel="History compaction"
        completedLabel={completed ? `Compacted history${duration ? ` in ${duration}` : ''}`
          : `History compaction failed${duration ? ` after ${duration}` : ''}`}
        indicator={<Icon name="file-reduce-line" />}
        startedAt={activity.startedAt}
      />
    )
  }

  if (activity.type === 'working') {
    return (
      <WorkingMessage
        key={activity.id}
        phaseId={activity.id}
        {...(activity.label === undefined ? {} : { label: activity.label })}
        startedAt={activity.startedAt}
      />
    )
  }

  if (activity.type === 'prefill') {
    return (
      <WorkingMessage
        key={activity.id}
        phaseId={activity.id}
        label={getProcessingLabel(TurnPhase.PromptProcessing, activity.id)}
        iconName="paint-line"
        ariaLabel="Leon’s prompt prefill"
        percentage={activity.percentage}
        startedAt={activity.startedAt}
      />
    )
  }

  if (activity.type === 'processing') {
    const currentRequest = activity.requests?.findLast((request) => request.isActive)
    if (currentRequest) {
      return (
        <WorkingMessage
          key={activity.id}
          phaseId={activity.id}
          label={currentRequest.activeLabel ?? 'Processing...'}
          {...(currentRequest.isRuntime ? { ariaLabel: 'Leon’s tool preparation' } : {})}
          {...(currentRequest.isGeneric ? {} : { iconName: currentRequest.iconName })}
          startedAt={currentRequest.startedAt}
        />
      )
    }

    const request = activity.inline ? activity.requests?.[0] : undefined
    if (request) {
      return (
        <ProcessGroup
          key={activity.id}
          active={false}
          animationId={activity.id}
          activeLabel="Processing..."
          ariaLabel={request.isRuntime ? 'Leon’s tool preparation' : 'Leon’s inference'}
          completedLabel={`${request.label} ${formatToolDuration(request.durationMs, DurationFormat.Precise)}`}
          indicator={<Icon name={`${request.iconName}`} />}
          startedAt={request.startedAt}
        />
      )
    }

    return (
      <ProcessGroup
        key={activity.id}
        active={false}
        animationId={activity.id}
        activeLabel="Processing..."
        ariaLabel="Leon’s processing"
        className="activity-timeline-parent"
        completedLabel={`Processed for ${formatToolDuration(activity.durationMs, DurationFormat.Compact)}`}
        indicator={<Icon name="cpu-line" />}
      >
        {activity.requests?.length ? (
          <div className="leon-message-activities activity-timeline">
            {activity.requests.map((request) => (
              <ProcessGroup
                key={request.id}
                active={false}
                animationId={request.id}
                activeLabel="Processing..."
                ariaLabel={request.isRuntime ? 'Leon’s tool preparation' : 'Leon’s inference'}
                completedLabel={`${request.label} ${formatToolDuration(request.durationMs, DurationFormat.Precise)}`}
                indicator={<Icon name={`${request.iconName}`} />}
                startedAt={request.startedAt}
              />
            ))}
          </div>
        ) : undefined}
      </ProcessGroup>
    )
  }
  if (activity.type === 'other') {
    return (
      <ProcessGroup
        key={activity.id}
        active={false}
        animationId={activity.id}
        activeLabel="Processing..."
        ariaLabel="Leon’s other processing"
        completedLabel={`Other processing for ${formatToolDuration(activity.durationMs, DurationFormat.Compact)}`}
        indicator={<Icon name="more-line" />}
      />
    )
  }

  if (activity.type === 'retry') {
    return (
      <ProcessGroup
        key={activity.id}
        active={false}
        animationId={activity.id}
        activeLabel="Retrying..."
        ariaLabel="Leon’s retries"
        startedAt={activity.startedAt}
        completedLabel={`Retried ${activity.count} ${activity.count === 1 ? 'time' : 'times'}`}
        indicator={<Icon name="refresh-line" />}
      />
    )
  }

  if (activity.type === 'review' || activity.type === 'answer') {
    const isReview = activity.type === 'review'
    const duration = formatToolDuration(activity.durationMs, DurationFormat.Compact)

    return (
      <ProcessGroup
        key={activity.id}
        active={false}
        animationId={activity.id}
        activeLabel={isReview ? 'Reviewing...' : 'Generating answer...'}
        ariaLabel={isReview ? 'Leon’s review' : 'Leon’s answer generation'}
        startedAt={activity.startedAt}
        completedLabel={isReview ? `Reviewed for ${duration}` : `Generated answer in ${duration}`}
        indicator={<Icon name={isReview ? 'search-eye-line' : 'pencil-ai-line'} />}
      />
    )
  }

  if (activity.type === 'thinking') {
    return (
      <ThinkingMessage
        key={activity.id}
        animationId={activity.id}
        details={activity.details}
        durationMs={activity.durationMs}
        isActive={activity.isActive}
        startedAt={activity.startedAt}
      />
    )
  }

  if (activity.type === 'preparation') {
    return (
      <ActivitySummary key={activity.id} animationId={activity.id}>
        <ToolPreparation key={activity.preparation.executionId} preparation={activity.preparation} />
      </ActivitySummary>
    )
  }

  if (activity.type === 'model-preparation') {
    const ready = activity.status === PreparationStatus.Ready
    const failed = activity.status === PreparationStatus.Failed
    const cancelled = activity.status === PreparationStatus.Cancelled
    const title = ready ? 'Local model loaded' : 'Loading local model'
    const detail = failed ? 'I couldn’t load my local model.'
      : cancelled ? 'I stopped waiting for my local model.' : undefined

    return (
      <ActivitySummary key={activity.id} animationId={activity.id}>
        <PreparationWidget title={title} status={activity.status} showCompletedProgress
          {...(detail ? { detail } : {})}
          {...(activity.percentage !== undefined ? { completed: activity.percentage, total: 100 } : {})}
        />
      </ActivitySummary>
    )
  }

  if (activity.type === 'summary') {
    if (activity.iconName) {
      const duration = formatToolDuration(activity.memory?.durationMs)
      const label = `${activity.content}${duration ? ` in ${duration}` : ''}`
      return (
        <ProcessGroup
          key={activity.id}
          active={false}
          animationId={activity.id}
          activeLabel={label}
          completedLabel={label}
          ariaLabel="Leon’s activity"
          className={clsx(activity.loadedFunctions && 'activity-timeline-parent')}
          startedAt={activity.startedAt}
          indicator={<Icon name={`${activity.iconName}`} />}
        >
          {activity.loadedFunctions ? (
            <div className="leon-message-activities activity-timeline">
              {activity.loadedFunctions.map((name) => (
                <ProcessGroup
                  key={name}
                  active={false}
                  animationId={`${activity.id}:${name}`}
                  activeLabel={name}
                  completedLabel={name}
                  ariaLabel="Loaded function"
                  indicator={<Icon name="function-line" />}
                />
              ))}
            </div>
          ) : activity.memory || activity.skill ? (
            <>
              {activity.memory && <MemoryDetails memory={activity.memory} title={activity.content} />}
              {activity.skill && <SkillDetails skill={activity.skill} />}
            </>
          ) : undefined}
        </ProcessGroup>
      )
    }
    return (
      <ActivitySummary key={activity.id} animationId={activity.id}>
        <MarkdownContent
          animationId={activity.id}
          startDelay={420}
          text={activity.content}
          active
        />
        {' '}
        <ActivityTimestamp timestamp={activity.startedAt} />
      </ActivitySummary>
    )
  }

  return <ExecutionActivity key={activity.id} activity={activity} isCurrent={isCurrent} isWaiting={isWaiting} />
}

export const LeonMessage = memo(function LeonMessage({ entry }: LeonMessageProps) {
  if (entry.browserUsePermission) {
    return <div className="leon-message">
      <Suspense fallback={<Loader size="sm" label="Getting browser access ready…" />}>
        <BrowserUsePermission {...entry.browserUsePermission} />
      </Suspense>
    </div>
  }
  if (entry.computerUsePermission) {
    return isDesktopClient() ? <ComputerUsePermission /> : <p>Open Leon Desktop to enable computer use.</p>
  }
  if (entry.connection) {
    return <Suspense fallback={<Loader size="sm" label="Getting connection setup ready…" />}>
      <ConnectionSetupCard connection={entry.connection} />
    </Suspense>
  }
  const bonusResponse = entry.bonusResponse
  const hasAnswer = entry.finalAnswer.trim().length > 0 || Boolean(
    entry.answerParts?.length || entry.artifacts?.length || entry.connections?.length
  )
  const activities = renderActivities(
    entry.activities,
    entry.status === FeedTurnStatus.InProgress && !entry.continues && !hasAnswer
  )
  const duration = formatToolDuration(entry.durationMs, DurationFormat.Compact)

  return (
    <div className="leon-message">
      {entry.origin === 'pulse' ? (
        <div>
          <div className="leon-message-origin">
            <Icon name={PULSE_ICON_NAME} />
            Pulse
          </div>
          {entry.pulseReason ? <p className="leon-message-pulse-reason">{entry.pulseReason}</p> : null}
        </div>
      ) : null}
      {entry.status === FeedTurnStatus.Completed && !entry.isMaintenance && !entry.continues && (activities.length > 0 || entry.hasTurnWork) ? (
        <ProcessGroup
          active={false}
          animationId={`${entry.id}:completed-work`}
          defaultExpanded={entry.activities.some(hasActiveActivityPreparation)}
          activeLabel="Working..."
          ariaLabel="Leon’s completed work"
          className="leon-message-work"
          completedLabel={`Worked for ${duration}`}
        >
          {activities.length > 0 ? <div className="leon-message-activities">{activities}</div> : undefined}
        </ProcessGroup>
      ) : activities}
      {!entry.continues && entry.macPermission && <MacPermissionStatus key={entry.macPermission} permission={entry.macPermission} />}
      {hasAnswer ? (
        <FinalAnswer animationId={`${entry.id}:${entry.answerGenerationId ?? 'accepted'}:final-answer`}
          active={entry.status !== FeedTurnStatus.Completed}
          parts={entry.answerParts}
          artifacts={entry.artifacts}
          connections={entry.connections}
          timestamp={entry.sentAt} metrics={entry.metrics}
          footer={bonusResponse !== undefined && bonusResponse.trim().length > 0 ? (
            <BonusResponse animationId={`${entry.id}:bonus-response`}>
              {bonusResponse}
            </BonusResponse>
          ) : undefined}>
          {entry.finalAnswer}
        </FinalAnswer>
      ) : null}
    </div>
  )
})
