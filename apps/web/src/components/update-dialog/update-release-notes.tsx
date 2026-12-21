import { Suspense } from 'react'
import { lazyRouteComponent } from '@tanstack/react-router'

import { DialogSection } from '@/components/dialog/dialog-section'
import { Loader } from '@/components/loader'
import { Status } from '@/components/status/status'
import { FeedAnimationProvider } from '@/components/streaming-text'
import { prefetchModule } from '@/utils/prefetch'
import { UPDATE_CHANGELOG_SECTIONS, type ReleaseChangeScope } from '../../../../../bridges/runtime/contracts/updates'

const LazyMarkdown = lazyRouteComponent(() => import('@/components/markdown-content'), 'MarkdownContent')

/** Warms the same renderer that the release notes will use on open. */
export function prefetchReleaseNotes(): void {
  prefetchModule(async () => LazyMarkdown.preload?.())
}

/**
 * Shares settled, selectable release notes between independent update products.
 * The dialog and its metadata can render while the Markdown engine loads.
 */
export function UpdateReleaseNotes({ id, title, version, date, summary, changelog, Markdown }: {
  id: string
  title: string
  version: string
  date?: string
  summary: string
  changelog?: Record<ReleaseChangeScope, string>
  Markdown?: typeof import('@/components/markdown-content').MarkdownContent
}) {
  const NotesMarkdown = Markdown ?? LazyMarkdown

  return <div className="update-release-notes">
    <h2 className="update-release-title">{title}</h2>
    <div className="update-release-meta">
      <Status variant="primary" label={version} />
      {date && <time dateTime={date}><Status variant="primary" label={date} /></time>}
    </div>
    <Suspense fallback={<Loader size="sm" label="Loading release notes…" />}>
      <FeedAnimationProvider historicalIds={[`${id}:`]}>
        {summary ? <NotesMarkdown animationId={`${id}:summary`} text={summary} />
          : <p className="update-description">I haven’t published release notes for this version yet.</p>}
        {changelog && UPDATE_CHANGELOG_SECTIONS.map(({ id: scope, label }) => changelog[scope] &&
          <DialogSection key={scope} title={label} className={`update-release-category-${scope}`} padded>
            <NotesMarkdown animationId={`${id}:${scope}`} text={changelog[scope]} />
          </DialogSection>)}
      </FeedAnimationProvider>
    </Suspense>
  </div>
}
