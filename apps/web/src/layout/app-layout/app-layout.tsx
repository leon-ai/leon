import { Outlet, useNavigate, useParams, useRouterState } from '@tanstack/react-router'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'

import { useOnboarding, useOnboardingView } from '@/data/onboarding'
import { Vibes } from '@/components/vibes'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/button'
import { Loader } from '@/components/loader'
import { PageContainer } from '@/layout/page-container'
import { Sidebar } from '@/layout/sidebar'
import { useAmbientConditions } from '@/data/ambient-conditions'
import { ProfileAccessGate, ProfileBoundary } from '@/data/profile'
import { ConversationConnection } from '@/data/conversation-connection'
import { restoreOverlayFocus } from '@/utils/overlay-focus'
import { DEFAULT_SETTINGS_CATEGORY, useDialogNavigation, type DialogView } from './dialog-navigation'
import { useMobileLayout } from './mobile-layout'
import {
  getVibesPreviewConfiguration,
  parseVibesPreviewSearch,
  VIBES_PREVIEW_PATH
} from '@/pages/vibes-preview-page/vibes-preview-search'

import './app-layout.sass'

const Setup = lazy(() => import('@/components/onboarding/setup').then(({ Setup }) => ({ default: Setup })))
const SettingsPage = lazy(() => import('@/pages/settings-page/settings-page').then(({ SettingsPage }) => ({ default: SettingsPage })))
const Insights = lazy(() => import('@/pages/insights-page/insights-page').then(({ Insights }) => ({ default: Insights })))

export function AppLayout() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  if (import.meta.env.DEV && pathname === VIBES_PREVIEW_PATH) {
    return <AuthenticatedAppLayout previewOnly />
  }

  return <ProfileBoundary><AuthenticatedAppLayout /></ProfileBoundary>
}

function AuthenticatedAppLayout({ previewOnly = false }: { previewOnly?: boolean }) {
  const location = useRouterState({
    select: (state) => state.location
  })
  const previewConfiguration = import.meta.env.DEV &&
    location.pathname === VIBES_PREVIEW_PATH
    ? getVibesPreviewConfiguration(parseVibesPreviewSearch(location.search))
    : undefined
  const { pending, query, status } = useOnboarding()
  const navigate = useNavigate()
  const introduction = status?.introduction
  const [introduced, setIntroduced] = useState<{ shareMetrics: boolean }>()
  useOnboardingView(introduced?.shareMetrics && !pending ? 'reached_home' : undefined)

  // The URL changes before the lazy session route replaces the previous outlet.
  const { sessionId } = useParams({ strict: false })
  const waitingForSession = introduction && sessionId !== introduction.sessionId
  const needsNavigation = introduction && location.pathname !== `/session/${introduction.sessionId}`
  useEffect(() => {
    if (introduction) {
      setIntroduced({ shareMetrics: Boolean(status?.shareMetrics) })
    }
    if (needsNavigation && introduction) {
      void navigate({ to: '/session/$sessionId', params: { sessionId: introduction.sessionId }, replace: true })
    }
  }, [needsNavigation, introduction, navigate, status?.shareMetrics])

  const { data: ambientConditions, isError: isAmbientUnavailable } = useAmbientConditions(
    !pending && previewConfiguration === undefined
  )
  const vibeEnvironment = previewConfiguration?.environment ??
    (ambientConditions === undefined || isAmbientUnavailable
      ? undefined
      : {
          season: ambientConditions.season,
          solarPhase: ambientConditions.solarPhase,
          weather: ambientConditions.weather?.condition ?? 'clear'
        })
  const { view, open, close } = useDialogNavigation()
  const dialog = previewOnly || pending ? undefined : view
  const returnFocus = useRef<HTMLElement | null>(null)
  const mobileBar = useRef<HTMLElement>(null)
  const restoreDrawerFocus = useRef(false)
  const mobile = useMobileLayout()
  const [drawerLocation, setDrawerLocation] = useState<string>()
  const drawerOpen = mobile && !dialog && drawerLocation === location.href

  function closeDrawer(): void {
    setDrawerLocation(undefined)
  }

  useEffect(() => {
    if (drawerOpen) {
      return
    }

    setDrawerLocation(undefined)
    if (!restoreDrawerFocus.current || !mobile || dialog) {
      return
    }

    const frame = requestAnimationFrame(() => {
      restoreDrawerFocus.current = false
      restoreOverlayFocus(mobileBar.current?.querySelector('button'))
    })
    return () => cancelAnimationFrame(frame)
  }, [drawerOpen, mobile, dialog])

  useEffect(() => {
    const root = document.documentElement
    const viewport = window.visualViewport
    if (!mobile || !viewport) {
      return
    }

    const values = new Map<string, number>()
    let frame: number | undefined

    function setPixels(property: string, value: number): void {
      if (values.get(property) !== value) {
        values.set(property, value)
        root.style.setProperty(property, `${value}px`)
      }
    }

    const updateViewport = (): void => {
      frame = undefined
      const { height, width, offsetTop, offsetLeft, scale } = viewport
      const bottom = scale === 1 ? Math.max(0, window.innerHeight - height - offsetTop) : 0

      // Keyboard focus can move the visual viewport as well as shrink it.
      setPixels('--visual-viewport-top', offsetTop)
      setPixels('--visual-viewport-left', offsetLeft)
      setPixels('--visual-viewport-width', width)
      setPixels('--visual-viewport-height', height)

      // Keep the conversation layout stable when the owner zooms in.
      if (scale === 1) {
        setPixels('--app-visible-height', height)
        setPixels('--app-viewport-bottom', bottom)
      }
    }

    function scheduleViewportUpdate(): void {
      if (frame !== undefined) {
        return
      }

      frame = requestAnimationFrame(updateViewport)
    }

    updateViewport()
    viewport.addEventListener('resize', scheduleViewportUpdate)
    viewport.addEventListener('scroll', scheduleViewportUpdate)
    return () => {
      viewport.removeEventListener('resize', scheduleViewportUpdate)
      viewport.removeEventListener('scroll', scheduleViewportUpdate)
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
      for (const property of values.keys()) {
        root.style.removeProperty(property)
      }
    }
  }, [mobile])

  function openDialog(next: DialogView): void {
    if (!view && document.activeElement instanceof HTMLElement) {
      returnFocus.current = drawerOpen
        ? mobileBar.current?.querySelector('button') ?? null
        : document.activeElement
    }
    open(next)
  }

  useEffect(() => {
    if (!dialog && returnFocus.current) {
      const element = returnFocus.current
      returnFocus.current = null
      restoreOverlayFocus(element)
    }
  }, [dialog])

  return (
    <div className="app-layout" data-onboarding={pending || undefined}
      data-welcome={introduced && !pending || undefined} data-drawer-open={drawerOpen || undefined}>
      {!previewOnly && <ConversationConnection />}
      {!pending && <>
        <Vibes
          animateTransitions={previewConfiguration === undefined}
          {...(vibeEnvironment === undefined
            ? {}
            : { environment: vibeEnvironment })}
        />
        <header ref={mobileBar} className="mobile-app-bar" inert={drawerOpen || Boolean(dialog)}>
          <Button className="mobile-app-menu" iconName="sidebar-unfold" tone="muted"
            ariaLabel="Open navigation" ariaExpanded={drawerOpen} ariaControls="app-sidebar"
            ariaHasPopup="dialog" onClick={() => {
              restoreDrawerFocus.current = true
              setDrawerLocation(location.href)
            }} />
        </header>
        {drawerOpen && <div className="mobile-sidebar-backdrop" onClick={closeDrawer} aria-hidden="true" />}
        <Sidebar inert={Boolean(dialog) || mobile && !drawerOpen}
          mobile={mobile} drawerOpen={drawerOpen} onDrawerClose={closeDrawer}
          onSettings={() => {
            if (dialog?.kind !== 'settings') {
              openDialog({ kind: 'settings', section: DEFAULT_SETTINGS_CATEGORY })
            }
          }}
          onInsights={() => openDialog({ kind: 'insights', tab: 'overview' })} />
      </>}
      <main className="app-main" inert={drawerOpen}>
        {previewOnly ? <PageContainer><Outlet /></PageContainer> : <ProfileAccessGate>
          <PageContainer inert={Boolean(dialog)}>
            {pending && (!introduction || waitingForSession) ? <div className="setup-page">
              {query.isError ? <Button onClick={() => void query.refetch()}>Retry setup</Button>
                : !introduction || status?.playOpening ? <Suspense fallback={<Loader label="Preparing setup…" />}>
                  <Setup />
                </Suspense> : <Loader label="Preparing setup…" />}
            </div> : <Outlet />}
          </PageContainer>
          {dialog && <Dialog title={dialog.kind === 'settings' ? 'Settings' : 'Insights'} onClose={close}
            open centered size="wide" hideFooter className={`routed-dialog routed-dialog-${dialog.kind}`}>
            <Suspense fallback={<Loader size="md" label={dialog.kind === 'settings' ? 'Opening settings…' : 'Opening insights…'} />}>
              {dialog.kind === 'settings'
                ? <SettingsPage view={dialog} open={open} />
                : <Insights view={dialog} open={open} />}
            </Suspense>
          </Dialog>}
        </ProfileAccessGate>}
      </main>
    </div>
  )
}
