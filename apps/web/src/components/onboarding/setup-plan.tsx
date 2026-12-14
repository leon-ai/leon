import { useLayoutEffect, useRef } from 'react'

import { ScrollContainer } from '../../../../../aurora/src/v2/components/scroll-container'
import { animateScroll } from '../../../../../aurora/src/v2/utils/animate-scroll'
import { SetupPhase, type SetupStep } from '../../../../../bridges/runtime/contracts/desktop-setup'
import { TaskList } from '@/components/task-list'
import type { FeedPlanStep } from '@/data/feed'
import { getAnimationVisibility } from '@/utils/animation-visibility'
import type { ConfigurationStep } from './configuration'

const FOLLOW_STEP_MS = 520
const RUNTIME_NAMES: Record<string, string> = { node: 'Node.js', python: 'Python' }
export type SetupTask = Omit<SetupStep, 'details'>

/** Only structured installer events belong in the plan. Keep diagnostic output in the logs. */
export function installationTasks(step: ConfigurationStep, steps: SetupTask[]): SetupTask[] {
  const archive = steps.find((item) => item.id === 'download')?.sublabel
  const tasks = steps.filter(({ group }) => group === step)
  switch (step) {
    case 'download':
      return steps.filter(({ id }) => id === 'release' || id === 'download')
    case 'verifying':
      return [{ id: step, label: 'Checking the file size and SHA-256 checksum', phase: SetupPhase.Running }]
    case 'extracting':
      return archive ? [{ id: step, label: `Extracting ${archive}`, phase: SetupPhase.Running }] : []
    case 'prepare':
      // The setup process loads its modules before it can report the first profile task.
      return tasks.length ? tasks : [{ id: step, label: 'Starting profile setup...', phase: SetupPhase.Running }]
    case 'start':
      return steps.filter(({ id }) => id === 'start' || id === 'ready')
    default:
      return tasks
  }
}

function taskLabel({ phase, group, label, sublabel, value, total }: SetupTask): string {
  if (phase === SetupPhase.Running && sublabel) {
    const percent = value != null && total && total > 0
      ? ` ${Math.min(100, Math.floor(100 * value / total))}%` : ''
    return `Downloading ${sublabel}...${percent}`
  }
  if (group === 'provisioning') {
    const program = RUNTIME_NAMES[label] ?? label
    if (phase === SetupPhase.Running) {
      return `Installing ${program}...`
    }
    return phase === SetupPhase.Complete ? `${program} installed` : program
  }
  return label
}

/** Follow each newly reported row, leaving manual scrolling alone between byte updates. */
export function SetupPlan({ tasks }: { tasks: SetupTask[] }) {
  const viewport = useRef<HTMLDivElement>(null)
  const latest = tasks.at(-1)

  useLayoutEffect(() => {
    const container = viewport.current
    const content = container?.firstElementChild
    if (!container || !content) {
      return
    }

    let stop: (() => void) | undefined
    const observer = new ResizeObserver(() => {
      stop?.()
      const target = container.scrollHeight - container.clientHeight
      if (!getAnimationVisibility()) {
        container.scrollTop = target
      } else if (Math.abs(target - container.scrollTop) >= 1) {
        stop = animateScroll(container, 'scrollTop', target, FOLLOW_STEP_MS)
      }
    })
    observer.observe(container)
    observer.observe(content)
    return () => {
      stop?.()
      observer.disconnect()
    }
  }, [latest?.id])

  const steps = tasks.map((task): FeedPlanStep => ({
    id: task.id, label: taskLabel(task), toolCalls: [],
    status: task.phase === SetupPhase.Running ? 'in_progress' :
      task.phase === SetupPhase.Complete ? 'completed' :
        task.phase === SetupPhase.Failed ? 'error' : 'pending'
  }))

  return <ScrollContainer className="configuration-plan" scrollRef={viewport}>
    <TaskList planId="installation" steps={steps} />
  </ScrollContainer>
}
