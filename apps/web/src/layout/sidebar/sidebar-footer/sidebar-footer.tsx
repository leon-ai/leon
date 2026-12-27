import { Icon } from '@/components/icon'
import { Suspense, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import { lazyRouteComponent, Link } from '@tanstack/react-router'

import { Tooltip } from '@/components/tooltip'
import { prefetchReleaseNotes } from '@/components/update-dialog/update-release-notes'
import { getPublicAssetPath, LEON_DISPLAY_VERSION } from '@/config'
import { useDialogIntent } from '@/layout/app-layout/dialog-intent'
import { prepareInsights, SettingsPage } from '@/layout/app-layout/dialog-pages'
import { useProfile } from '@/data/profile'
import { useAmbientConditions } from '@/data/ambient-conditions'
import { AppShortcutKey, getAppShortcutAria } from '@/utils/keyboard-shortcuts'
import { restoreOverlayFocus } from '@/utils/overlay-focus'

import './sidebar-footer.sass'

const CurrentReleaseNotesDialog = lazyRouteComponent(
  () => import('@/components/update-dialog/installed-update-dialog'), 'CurrentReleaseNotesDialog'
)

const DISCORD_URL = 'https://discord.gg/MNQqqKg'
const [displayVersion = LEON_DISPLAY_VERSION, buildMetadata] = LEON_DISPLAY_VERSION.split('+', 2)

export type Mood = 'sad' | 'cocky' | 'tired' | 'angry' | 'happy'

const MOOD_ASSET_PATHS: Record<Mood, string> = {
  sad: getPublicAssetPath('img/moods/sad.svg'),
  cocky: getPublicAssetPath('img/moods/cocky.svg'),
  tired: getPublicAssetPath('img/moods/tired.svg'),
  angry: getPublicAssetPath('img/moods/angry.svg'),
  happy: getPublicAssetPath('img/moods/happy.svg')
}

type MoodIconStyle = CSSProperties & {
  '--sidebar-footer-mood-icon': string
}

interface SidebarFooterProps {
  mood?: Mood
  onInsights: () => void
  onSettings: () => void
}

function openDialog(event: MouseEvent<HTMLAnchorElement>, open: () => void): void {
  if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.preventDefault()
    open()
  }
}

export function SidebarFooter({
  mood: previewMood, onInsights, onSettings
}: SidebarFooterProps) {
  const intent = useDialogIntent()
  const profile = useProfile()
  const releaseNotesButton = useRef<HTMLButtonElement>(null)
  const [releaseNotes, setReleaseNotes] = useState<{ open: boolean } | null>(null)
  const ambient = useAmbientConditions()
  const currentMood = ambient.data?.mood
  // Leon's upbeat default uses the happy artwork.
  const mood = previewMood ?? (currentMood === 'default' ? 'happy' : currentMood)
  const moodLabel = mood ? `${mood.charAt(0).toUpperCase()}${mood.slice(1)} mood` : 'Mood unavailable'
  const moodIconStyle: MoodIconStyle | undefined = mood ? {
    '--sidebar-footer-mood-icon': `url("${MOOD_ASSET_PATHS[mood]}")`
  } : undefined

  return (
    <footer className="sidebar-footer sidebar-footer-slot">
      <a
        className="sidebar-footer-link"
        href={DISCORD_URL}
        target="_blank"
        rel="noreferrer"
      >
        <Icon name="discord-line" className="sidebar-footer-link-icon" />
        <span className="sidebar-footer-link-label">
          Join us on Discord
        </span>
      </a>
      <div className="sidebar-footer-status">
        <Tooltip message="Settings" position="right">
          <Link to="/settings" {...intent(() => SettingsPage.preload?.())} className="sidebar-footer-settings" aria-label="Settings" aria-keyshortcuts={getAppShortcutAria(AppShortcutKey.Settings)}
            onClick={(event) => openDialog(event, onSettings)}>
            <Icon name="settings-line" />
          </Link>
        </Tooltip>
        <Tooltip message="Insights" position="right">
          <Link to="/insights" {...intent(() => prepareInsights(profile))} className="sidebar-footer-settings" aria-label="Insights"
            onClick={(event) => openDialog(event, onInsights)}>
            <Icon name="trend-chart-line" />
          </Link>
        </Tooltip>
        <button
          type="button"
          className="sidebar-footer-status-label"
          ref={releaseNotesButton}
          aria-label={`${LEON_DISPLAY_VERSION} release notes`}
          aria-haspopup="dialog"
          onPointerEnter={prefetchReleaseNotes}
          onFocus={prefetchReleaseNotes}
          onClick={() => setReleaseNotes({ open: true })}
        >
          <span className="sidebar-footer-version">
            {displayVersion}
            {buildMetadata && <><wbr />+{buildMetadata}</>}
          </span>
        </button>
        <div className="sidebar-footer-mood">
          <Tooltip message={moodLabel} position="right">
            <span
              className="sidebar-footer-mood-trigger"
              role="img"
              aria-label={moodLabel}
              tabIndex={0}
            >
              <span
                className="sidebar-footer-mood-icon"
                style={moodIconStyle}
                aria-hidden="true"
              />
            </span>
          </Tooltip>
        </div>
      </div>
      {releaseNotes && <Suspense fallback={null}><CurrentReleaseNotesDialog version={displayVersion} open={releaseNotes.open}
        onClose={() => setReleaseNotes({ open: false })} onAfterClose={() => {
          setReleaseNotes(null)
          restoreOverlayFocus(releaseNotesButton.current)
        }} /></Suspense>}
    </footer>
  )
}
