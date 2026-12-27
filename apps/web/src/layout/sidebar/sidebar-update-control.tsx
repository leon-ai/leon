import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { lazyRouteComponent } from '@tanstack/react-router'

import { saveWebPreference, WebPreferenceKey } from '@/utils/web-preferences'
import { useProfile } from '@/data/profile'
import { useDesktopUpdates } from '@/data/desktop-updates'
import { useUpdates } from '@/data/updates'
import { useToast } from '@/components/toast'
import { RestartDialog } from '@/components/update-dialog/restart-dialog'
import { SidebarUpdateButton } from './sidebar-update-button'
import { UpdatePhase, UpdateStage, type InstalledRelease, type UpdateCheck, type UpdateStep } from '../../../../../bridges/runtime/contracts/updates'

const RESTART_REMINDER_DELAY_MS = 7 * 24 * 60 * 60 * 1_000
const SidebarUpdateCallout = lazyRouteComponent(
  () => import('./sidebar-update-callout'), 'SidebarUpdateCallout'
)
const InstalledUpdateDialog = lazyRouteComponent(
  () => import('@/components/update-dialog/installed-update-dialog'), 'InstalledUpdateDialog'
)

/**
 * Weight concurrent downloads by size and wait for all active totals before showing a percentage.
 */
function downloadPercent(downloads: (Pick<UpdateStep, 'downloadedBytes' | 'totalBytes'> | null)[]): number | undefined {
  let received = 0
  let total = 0

  for (const progress of downloads) {
    if (!progress || progress.downloadedBytes === null || !progress.totalBytes || progress.totalBytes < 0) {
      return undefined
    }
    received += Math.min(progress.totalBytes, Math.max(0, progress.downloadedBytes))
    total += progress.totalBytes
  }

  return total ? Math.floor(received / total * 100) : undefined
}

/**
 * Connects explicit owner actions to shared update state while keeping checking
 * motion independent of the cloud icon's artwork and the button's label.
 */
export function SidebarUpdateControl({ updateSlot }: { updateSlot: HTMLDivElement | null }) {
  const profile = useProfile()
  const desktop = useDesktopUpdates()
  const { query, check, prepare, apply } = useUpdates(profile, desktop.query.data?.phase === 'ready')
  const [notes, setNotes] = useState<InstalledRelease | null>(null)
  const seenKey = `${WebPreferenceKey.InstalledRelease}.${profile}` as const
  const { showToast } = useToast()
  const [releaseCheck, setReleaseCheck] = useState<UpdateCheck | null>(null)
  const [UpdateDialog, setUpdateDialog] = useState<typeof import('@/components/update-dialog/update-dialog').UpdateDialog>()
  const [openingDialog, setOpeningDialog] = useState(false)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [nativeVersion, setNativeVersion] = useState<string | null>(null)
  const [prompt, setPrompt] = useState(false)
  const installingNative = useRef(false)
  const requestedRestart = useRef<string | null>(null)
  const { mutate: relaunch } = desktop.relaunch
  const state = query.data?.state
  const offer = query.data?.check
  const native = desktop.query.data
  const installing = apply.isPending || Boolean(state && [UpdatePhase.Scheduled, UpdatePhase.Installing, UpdatePhase.Restarting].some((phase) => phase === state.phase))
  const downloads = [
    ...(native?.phase === 'downloading' ? [native.progress] : []),
    ...(state?.phase === UpdatePhase.Preparing && state.progress?.phase === UpdateStage.Downloading
      ? [state.progress] : [])
  ]
  const downloading = downloads.length > 0
  const preparing = prepare.isPending || state?.phase === UpdatePhase.Preparing || downloading
  const updating = preparing || installing || desktop.install.isPending || native?.phase === 'installing'
  const checking = check.isPending || desktop.check.isPending || openingDialog || native?.phase === 'checking'
  const activity = downloading ? 'downloading'
    : preparing ? 'preparing'
      : updating || nativeVersion ? 'updating'
        : checking ? 'checking' : undefined
  const serverReady = state?.phase === UpdatePhase.Ready && Boolean(state.tag)
  const desktopReady = native?.phase === 'ready'
  // A combined update has one restart decision, even if the downloads finish in a different order.
  const ready = !checking && !updating && !nativeVersion &&
    (serverReady && (!native?.version || desktopReady) ||
      desktopReady && (check.isError || (!query.isPending && (!offer?.release || !offer.canInstall))))

  const requiredReason = (serverReady && state?.requiredReason) || (desktopReady && native.requiredReason) || undefined
  // A combined restart has only been available since the last package became ready.
  // Use the existing status refresh to age the reminder without another timer.
  const readyAt = Math.max(
    serverReady ? state?.readyAt ?? Infinity : 0,
    desktopReady ? native.readyAt ?? Infinity : 0
  )
  const remind = ready && !requiredReason && query.dataUpdatedAt >= readyAt + RESTART_REMINDER_DELAY_MS
  const busy = query.data?.busy
  const serverRelease = query.data?.installed
  const desktopRelease = native?.installed
  const checkedNotes = useRef<string | null>(null)
  const noteVersions = [serverRelease?.version, desktopRelease?.version].filter(Boolean).join(',')
  const rememberNotes = useCallback(() => saveWebPreference(seenKey, noteVersions), [seenKey, noteVersions])

  useEffect(() => {
    // Only the newly loaded client should show completion. The previous page
    // may briefly see the very same receipt while coordinating a restart.
    if (!query.data || desktop.query.isLoading || checkedNotes.current === profile) {
      return
    }
    checkedNotes.current = profile
    setNotes(null)
    if (installing || pending || nativeVersion || !serverRelease && !desktopRelease) {
      return
    }
    const seen = (localStorage.getItem(seenKey) ?? '').split(',')
    const release = [serverRelease, desktopRelease].find((item) => item && !seen.includes(item.version))
    if (release) {
      setNotes(release)
    }
  }, [desktop.query.isLoading, desktopRelease, installing, nativeVersion, pending, profile, query.data, seenKey, serverRelease])

  useEffect(() => {
    if (!installing) {
      return
    }
    const beforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      // Browsers own the confirmation copy. The accepted job continues in the server
      // after a tab closes; this handler never cancels or repeats installation.
      event.returnValue = true
    }
    window.addEventListener('beforeunload', beforeUnload)

    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [installing])

  useEffect(() => {
    if (!pending && installing && state && state.phase !== UpdatePhase.Ready) {
      setPending(state.id)
      return
    }
    if (!pending || state?.id !== pending) {
      return
    }
    if (state.phase === UpdatePhase.Completed && !nativeVersion) {
      // Browser tabs and external servers refresh only the web app. A local
      // Desktop relaunch must follow the owner's own restart request.
      setPending(null)
      if (requestedRestart.current === pending) {
        requestedRestart.current = null
        relaunch(pending, { onError: () => window.location.reload() })
      } else {
        window.location.reload()
      }
    } else if (state.phase === UpdatePhase.Failed) {
      setPending(null)
      setNativeVersion(null)
      setOpen(false)
      showToast({ type: 'error', title: 'I couldn’t finish updating', description: state.error ?? 'Please try again.' })
    }
  }, [installing, nativeVersion, pending, relaunch, showToast, state])

  useEffect(() => {
    if (!nativeVersion || updating || installingNative.current) {
      return
    }
    // Keep the accepted server job independent. Native replacement follows its
    // successful receipt, so restarting Electron cannot interrupt preparation.
    if (pending && (state?.id !== pending || state.phase !== UpdatePhase.Completed)) {
      return
    }
    const native = desktop.query.data
    if (native?.phase === 'failed' || native?.version !== nativeVersion) {
      setNativeVersion(null)
      setPending(null)
      showToast({ type: 'error', title: 'I couldn’t finish updating',
        description: native?.error ?? 'My app update changed. Please check again.' })
      return
    }
    if (native.phase === 'ready') {
      installingNative.current = true
      desktop.install.mutate(undefined, { onError: () => {
        installingNative.current = false
        setNativeVersion(null)
        setPending(null)
      } })
    }
  }, [desktop.install, desktop.query.data, nativeVersion, pending, showToast, state, updating])

  useEffect(() => {
    if (!prompt || preparing) {
      return
    }
    if (state?.phase === UpdatePhase.Failed || native?.phase === 'failed') {
      setPrompt(false)
      showToast({ type: 'error', title: 'I couldn’t prepare my update',
        description: state?.error ?? native?.error ?? 'Please try again.' })
    }
  }, [prompt, preparing, state, native, showToast])

  function restart(): void {
    if (busy) {
      setPrompt(true)
      return
    }
    if (!ready) {
      return
    }
    setPrompt(false)
    setOpen(false)
    if (serverReady && state?.tag) {
      // Pin the desktop version only after the server accepts this exact receipt.
      apply.mutate({ tag: state.tag, id: state.id }, { onSuccess: (accepted) => {
        if (native && !desktopReady) {
          requestedRestart.current = accepted.state?.id ?? null
        }
        setPending(accepted.state?.id ?? null)
        setNativeVersion(desktopReady ? native.version : null)
      } })
    } else if (desktopReady) {
      desktop.install.mutate()
    }
  }

  async function updateLeon(): Promise<void> {
    if (installing || prepare.isPending || nativeVersion) {
      return
    }
    setOpen(false)
    try {
      if (native?.phase === 'failed') {
        await desktop.check.mutateAsync()
      } else if (native?.phase === 'available') {
        await desktop.download.mutateAsync()
      }
      if (!serverReady && state?.phase !== UpdatePhase.Preparing && releaseCheck?.canInstall && releaseCheck.release) {
        await prepare.mutateAsync(releaseCheck.release.tag)
      }
      setPrompt(true)
    } catch {
      // Shared mutation handling reports failures once. A retry reopens the offer.
      setPrompt(false)
    }
  }

  async function openUpdateDialog(): Promise<void> {
    setOpeningDialog(true)
    try {
      // Keep the cloud busy until the lazy dialog and its Markdown renderer are ready.
      const { UpdateDialog: LoadedUpdateDialog } = await import('@/components/update-dialog/update-dialog')
      setUpdateDialog(() => LoadedUpdateDialog)
      setOpen(true)
    } catch {
      showToast({ type: 'error', title: 'I couldn’t open the update dialog', description: 'Refresh the page and try again.' })
    } finally {
      setOpeningDialog(false)
    }
  }

  function checkForUpdates(): void {
    const nativeCheck = native?.supported && !desktopReady
      ? desktop.check.mutateAsync().catch(() => null)
      : Promise.resolve(native)
    check.mutate(undefined, { onSuccess: async (snapshot) => {
      const host = await nativeCheck
      // A packaged server starts staging on discovery, including manual checks.
      if (snapshot.state?.phase === UpdatePhase.Preparing || snapshot.state?.phase === UpdatePhase.Ready) {
        return
      }
      if (snapshot.check?.release) {
        setReleaseCheck(snapshot.check)
        void openUpdateDialog()
      } else if (snapshot.check && host !== null && !host?.version) {
        showToast({ type: 'success', title: 'I’m already up to date',
          description: `I’m running v${snapshot.check.currentVersion}.` })
      }
    } })
  }

  return <>
    <SidebarUpdateButton available={Boolean(offer?.release || native?.version)} ready={ready}
      activity={activity} percent={downloadPercent(downloads)} onClick={ready ? restart : checkForUpdates} />
    {remind && updateSlot && createPortal(
      <Suspense fallback={null}>
        <SidebarUpdateCallout onRestart={restart} />
      </Suspense>,
      updateSlot
    )}
    <RestartDialog open={ready && (prompt || Boolean(requiredReason))} requiredReason={requiredReason}
      busy={busy} onLater={() => setPrompt(false)} onRestart={restart} />
    {notes && !open && !prompt && !requiredReason &&
      <Suspense fallback={null}><InstalledUpdateDialog release={notes} onShown={rememberNotes} onClose={() => setNotes(null)} /></Suspense>}
    {UpdateDialog && <UpdateDialog check={releaseCheck} open={open} desktop={native}
      onClose={() => setOpen(false)} onAfterClose={() => {
        setReleaseCheck(null)
        setUpdateDialog(undefined)
      }} onUpdate={() => void updateLeon()} />}
  </>
}
