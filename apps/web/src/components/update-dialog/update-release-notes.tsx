import { DialogSection } from '@/components/dialog/dialog-section'
import { Status } from '@/components/status/status'
import { MarkdownContent } from '@/components/markdown-content'
import { FeedAnimationProvider } from '@/components/streaming-text'
import { UPDATE_CHANGELOG_SECTIONS, type ReleaseChangeScope } from '../../../../../bridges/runtime/contracts/updates'

/**
 * Shares settled, selectable release notes between independent update products.
 * Markdown engines load only while the owner is reading an update view.
 */
export function UpdateReleaseNotes({ id, title, version, date, summary, changelog }: {
  id: string
  title: string
  version: string
  date?: string
  summary: string
  changelog?: Record<ReleaseChangeScope, string>
}) {
  return <div className="update-release-notes">
    <h2 className="update-release-title">{title}</h2>
    <div className="update-release-meta">
      <Status variant="primary" label={version} />
      {date && <time dateTime={date}><Status variant="primary" label={date} /></time>}
    </div>
    <FeedAnimationProvider historicalIds={[`${id}:`]}>
      {summary ? <MarkdownContent animationId={`${id}:summary`} text={summary} />
        : <p className="update-description">I haven’t published release notes for this version yet.</p>}
      {changelog && UPDATE_CHANGELOG_SECTIONS.map(({ id: scope, label }) => changelog[scope] &&
        <DialogSection key={scope} title={label} className={`update-release-category-${scope}`} padded>
          <MarkdownContent animationId={`${id}:${scope}`} text={changelog[scope]} />
        </DialogSection>)}
    </FeedAnimationProvider>
  </div>
}
