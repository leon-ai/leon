import { UpdatePhase } from './update-status.js'

export { UpdatePhase, UpdateStage, LEON_UPDATE_EXIT_CODE } from './update-status.js'

export interface UpdateStep {
  id: string
  status: 'running' | 'completed' | 'failed'
  downloadedBytes: number | null
  totalBytes: number | null
  details: string[]
}

export const UPDATE_CHANGELOG_SECTIONS = [
  { id: 'new', label: 'New', headings: ['new', 'features', 'new features'] },
  { id: 'improvements', label: 'Improvements', headings: ['improvements', 'improved'] },
  { id: 'fixes', label: 'Fixes', headings: ['fixes', 'fixed', 'bug fixes'] },
  { id: 'removed', label: 'Removed', headings: ['removed'] }
] as const

export type ReleaseChangeScope = typeof UPDATE_CHANGELOG_SECTIONS[number]['id']

/**
 * Keeps Markdown continuation blocks inside their change list item.
 */
export function formatReleaseChanges(items: readonly string[]): string {
  return items.map((item) => `- ${item.trim().replaceAll('\n', '\n  ')}`).join('\n')
}

export const RELEASE_DATE_COMMENT_PREFIX = '<!-- leon-release-date: '
export const RELEASE_DATE_COMMENT_SUFFIX = ' -->'

/**
 * Validates a calendar day in the canonical UTC date format.
 */
export function isReleaseDate(value: string): boolean {
  const date = new Date(value)

  return value.length === 10 && Number.isFinite(date.getTime()) && date.toISOString().split('T')[0] === value
}

export interface UpdateRelease {
  requiredReason?: string
  date?: string
  tag: string
  version: string
  title: string
  publishedAt: string
  markdown: string
  highlights: string
  changelog: Record<ReleaseChangeScope, string>
  url: string
}

export interface InstalledRelease {
  version: string
  title: string
  date?: string
  highlights: string
  changelog?: Record<ReleaseChangeScope, string>
}

export interface UpdateState {
  requiredReason?: string
  readyAt?: number
  desktopProtocolVersion?: number
  tag?: string
  id: string
  phase: typeof UpdatePhase[keyof typeof UpdatePhase]
  version: string
  error: string | null
  steps?: UpdateStep[]
  progress?: { phase: string, downloadedBytes: number | null, totalBytes: number | null } | null
}

export interface UpdateCheck {
  currentVersion: string
  channel: 'main'
  release: UpdateRelease | null
  canInstall: boolean
  reason: string | null
}

export interface UpdateSnapshot {
  busy?: boolean
  installed?: InstalledRelease
  check: UpdateCheck | null
  state: UpdateState | null
}

export interface DesktopUpdateSnapshot {
  readyAt?: number
  installed?: InstalledRelease
  requiredReason?: string | undefined
  supported: boolean
  currentVersion: string
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'failed'
  version: string | null
  releaseNotes: string
  progress: { downloadedBytes: number, totalBytes: number } | null
  error: string | null
  reason: string | null
}

export interface GitUpdateJob extends UpdateState {
  root: string
  expectedHead: string
  revision: string
  pnpm: string
  profile: string
}

export interface RuntimeUpdateJob extends UpdateState {
  kind: 'runtime'
  root: string
  installation: string
  expectedVersion: string
  profile: string
  asset: {
    name: string
    version: string
    platform: string
    bytes: number
    sha256: string
    url: string
  }
}

export type UpdateJob = (GitUpdateJob | RuntimeUpdateJob) & { release?: InstalledRelease }

/**
 * Share the same public receipt while the server is online and during restarts.
 * Paths, commands and profile details stay with the host.
 */
export function publicUpdateState(job: UpdateJob | null): UpdateState | null {
  if (!job) {
    return null
  }

  const { id, tag, phase, version, error, progress, steps, requiredReason, readyAt, desktopProtocolVersion } = job

  return {
    id, phase, version, error, progress: progress ?? null, steps: steps ?? [],
    ...(tag && { tag }), ...(requiredReason && { requiredReason }), ...(readyAt && { readyAt }),
    ...(desktopProtocolVersion !== undefined && { desktopProtocolVersion })
  }
}
