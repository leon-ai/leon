import type { ReactNode } from 'react'
import type { FeedPlanStep } from '@/data/feed'
import { TaskListItem } from '@/components/task-list-item'

import './task-list.sass'

interface TaskListProps {
  planId: string
  steps: FeedPlanStep[]
  renderStepActivities?: (step: FeedPlanStep) => ReactNode
}

export function TaskList({ planId, steps, renderStepActivities }: TaskListProps) {
  return (
    <ol className="task-list activity-timeline" aria-label="Execution plan">
      {steps.map((step, index) => (
        <TaskListItem key={`${step.id}:${index}`} animationId={`${planId}:step:${step.id}:${index}`}
          step={step} renderStepActivities={renderStepActivities} />
      ))}
    </ol>
  )
}
