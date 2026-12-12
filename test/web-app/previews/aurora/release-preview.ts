import release from '../../../../release.json' with { type: 'json' }
import { formatUpdateMarkdown } from '../../../fixtures/updates'
import {
  formatReleaseChanges,
  UPDATE_CHANGELOG_SECTIONS,
  type ReleaseChangeScope,
  type UpdateCheck
} from '../../../../bridges/runtime/contracts/updates'

const { title, date, version, summary, changes } = release
const tag = `v${version}`
const highlights = summary.join('\n\n')
const changelog = Object.fromEntries(UPDATE_CHANGELOG_SECTIONS.map(({ id }) => [
  id, formatReleaseChanges(changes[id])
])) as Record<ReleaseChangeScope, string>

// The gallery always offers the authored release, even when Leon is already current.
export const PREVIEW_UPDATE = {
  currentVersion: version,
  channel: 'development',
  canInstall: true,
  reason: null,
  release: {
    title, date, version, tag, highlights, changelog,
    publishedAt: new Date(date).toISOString(),
    url: `https://github.com/leon-ai/leon/releases/tag/${tag}`,
    markdown: formatUpdateMarkdown(highlights, changelog)
  }
} satisfies UpdateCheck
