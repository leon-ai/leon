import { SetupPhase, type SetupStep } from '../../../../../bridges/runtime/contracts/desktop-setup'
import { SetupPlan, type SetupTask } from '../onboarding/setup-plan'
import { runtimeName } from './runtime-name'

const LABELS: Record<string, [string, string]> = {
  instance: ['Checking my server', 'Server checked'],
  source: ['Checking my installation', 'Installation checked'],
  release: ['Finding my server', 'Server found'],
  download: ['Downloading server', 'Server downloaded'],
  verifying: ['Verifying my server', 'Server verified'],
  extracting: ['Unpacking my server', 'Server unpacked'],
  provisioning: ['Checking my runtimes', 'Runtimes checked'],
  prepare: ['Preparing my profile', 'Profile prepared'],
  vibes: ['Preparing artwork', 'Artwork ready'],
  tools: ['Checking my tools and skills', 'Tools and skills checked'],
  restart: ['Restarting my server', 'Server stopped'],
  start: ['Starting my server', 'Server started'],
  ready: ['Waiting for my server', 'Server ready'],
  update: ['Checking my update', 'Update checked'],
  'update-install': ['Installing my update', 'Update installed'],
  'update-restart': ['Restarting my server', 'Server restarted'],
  'desktop-update': ['Installing Desktop', 'Desktop installed']
}

/**
 * Keep one row per launcher milestone. Nested profile tasks update their group
 * in place so diagnostic output and the full installer checklist stay out.
 */
export default function StartupPlan({ steps }: { steps: SetupStep[] }) {
  const milestones = new Map<string, SetupStep>()
  for (const step of steps) {
    const id = step.group === 'provisioning' ? step.id : step.group ?? step.id
    if (step.group === 'provisioning' || Object.hasOwn(LABELS, id)) {
      milestones.set(id, step)
    }
  }

  const latest = [...milestones.keys()].at(-1)
  const tasks: SetupTask[] = []
  for (const [id, step] of milestones) {
    const { value = null, total = null } = step
    if (step.phase === SetupPhase.Failed) {
      tasks.push(step)
      continue
    }
    if (step.group === 'provisioning') {
      // The runtime event keeps its ID when the download turns into an install.
      const program = runtimeName(step.label)
      tasks.push({
        id: `download:${id}`, label: `${program} downloaded`, sublabel: program, value, total,
        phase: step.sublabel ? step.phase : SetupPhase.Complete
      })
      if (!step.sublabel) {
        tasks.push(step)
      }
      continue
    }

    // The host keeps the parent running while it reports finer milestones.
    const active = id === latest && step.phase === SetupPhase.Running
    const [running, done] = LABELS[id]!
    const action = step.id === 'task:setupToolsDependencies' ? 'Setting up dependencies' : running
    let sublabel = step.sublabel
    if (id === 'download') {
      sublabel = 'server'
    } else if (id === 'extracting') {
      sublabel = null
    } else if (id === 'vibes' && sublabel) {
      sublabel = 'artwork'
    }
    tasks.push({
      id, phase: active ? SetupPhase.Running : SetupPhase.Complete, sublabel: sublabel ?? null, value, total,
      label: active ? `${action}...` : done
    })
  }
  return <SetupPlan tasks={tasks} />
}
