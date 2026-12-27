import { useEffect, useRef, useState, type TransitionEvent } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { clsx } from 'clsx'

import './sidebar.sass'
import { getPublicAssetPath } from '@/config'
import { Button } from '@/components/button'
import { Dialog } from '@/components/dialog'
import { Loader } from '@/components/loader'
import { prefetchModule } from '@/utils/prefetch'
import { useToast } from '@/components/toast'
import { useTheme } from '@/hooks/use-theme'
import { loadImage } from '@/utils/load-image'
import { restoreOverlayFocus } from '@/utils/overlay-focus'
import { AppShortcutKey, hasAppModifier, NEW_SESSION_REQUIRES_SHIFT } from '@/utils/keyboard-shortcuts'
import { COARSE_POINTER_QUERY } from '@/layout/app-layout/mobile-layout'
import {
  getStoredSidebarExpanded,
  saveSidebarExpanded,
  registerThemePreparation
} from '@/theme'

import { Logo } from './logo'
import { Menu, ScrollableMenu } from './menu'
import { SessionList } from './session-list'
import { SidebarFooter } from './sidebar-footer'
import { SidebarUpdateControl } from './sidebar-update-control'

const DARK_THEME_LOGO_SRC = getPublicAssetPath('img/logo-for-dark-bg-text.svg')
const LIGHT_THEME_LOGO_SRC = getPublicAssetPath(
  'img/logo-for-light-bg-text.svg'
)
const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)'
const SCROLL_MASK_FADE_DISTANCE_PX = 54
type SearchModule = typeof import('@/components/search-sessions-dialog')
// Warmed dialogs render immediately; failed imports remain retryable on demand.
let searchModule: SearchModule | undefined
let searchRequest: Promise<SearchModule> | undefined

function loadSearchSessions(): Promise<SearchModule> {
  searchRequest ??= import('@/components/search-sessions-dialog').then((module) => {
    searchModule = module
    return module
  }).catch((error: unknown) => {
    searchRequest = undefined
    throw error
  })

  return searchRequest
}

function DeferredSearchSessions({ onSessionSelect }: { onSessionSelect: () => void }) {
  const [content, setContent] = useState(() => searchModule)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const { showToast } = useToast()
  useEffect(() => {
    let cancelled = false
    void loadSearchSessions().then((module) => {
      if (!cancelled) {
        setContent(module)
      }
    }).catch(() => {
      if (!cancelled) {
        setFailed(true)
        showToast({ type: 'error', title: 'Could not load search', description: 'Check your network connection and try again.' })
      }
    })

    return () => {
      cancelled = true
    }
  }, [attempt, showToast])

  if (content) {
    return <content.SearchSessionsDialog onSessionSelect={onSessionSelect} />
  }
  if (failed) {
    return <Button onClick={() => {
      setFailed(false)
      setAttempt((value) => value + 1)
    }}>Retry loading search</Button>
  }

  return <Loader size="sm" label="Loading search…" />
}

function shouldReduceMotion(): boolean {
  return window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches
}

export function Sidebar({ inert, mobile, drawerOpen, onDrawerClose, onInsights, onSettings }: {
  inert?: boolean
  mobile: boolean
  drawerOpen: boolean
  onDrawerClose: () => void
  onInsights: () => void
  onSettings: () => void
}) {
  const navigate = useNavigate()
  const drawerClose = useRef<HTMLDivElement>(null)
  const sidebarScrollAreaRef = useRef<HTMLDivElement>(null)
  const [updateSlot, setUpdateSlot] = useState<HTMLDivElement | null>(null)
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  const theme = useTheme()
  const [sidebarExpanded, setSidebarExpanded] = useState(getStoredSidebarExpanded)
  const [sidebarContentCollapsed, setSidebarContentCollapsed] = useState(
    () => !getStoredSidebarExpanded()
  )
  const [sidebarClosing, setSidebarClosing] = useState(false)
  const [sidebarScrollAreaScrolled, setSidebarScrollAreaScrolled] =
    useState(false)
  const [searchSessionsDialogOpen, setSearchSessionsDialogOpen] =
    useState(false)
  const expanded = mobile || sidebarExpanded
  const collapsed = !mobile && sidebarContentCollapsed
  const prefetchHistory = !window.matchMedia(COARSE_POINTER_QUERY).matches

  useEffect(() => {
    if (drawerOpen) {
      drawerClose.current?.querySelector('button')?.focus({ preventScroll: true })
    }
  }, [drawerOpen])

  useEffect(() => registerThemePreparation(async (nextTheme) => {
    await loadImage(
      nextTheme === 'dark' ? DARK_THEME_LOGO_SRC : LIGHT_THEME_LOGO_SRC,
      'high'
    )
  }), [])

  function updateSidebarExpanded(nextSidebarExpanded: boolean): void {
    if (nextSidebarExpanded) {
      setSidebarClosing(false)
      setSidebarContentCollapsed(false)
      setSidebarExpanded(true)
      saveSidebarExpanded(true)
      return
    }

    setSidebarClosing(true)
    setSidebarExpanded(nextSidebarExpanded)
    saveSidebarExpanded(nextSidebarExpanded)

    if (shouldReduceMotion()) {
      setSidebarContentCollapsed(true)
      setSidebarClosing(false)
    }
  }

  function handleSidebarTransitionEnd(
    event: TransitionEvent<HTMLElement>
  ): void {
    if (
      event.propertyName !== 'width' ||
      sidebarExpanded
    ) {
      return
    }

    setSidebarContentCollapsed(true)
    setSidebarClosing(false)
  }

  function handleSidebarScroll(): void {
    const scrollArea = sidebarScrollAreaRef.current

    if (scrollArea === null) {
      return
    }

    const scrollTop = Math.max(0, scrollArea.scrollTop)
    const maskOpacity = Math.min(
      scrollTop / SCROLL_MASK_FADE_DISTANCE_PX,
      1
    )

    scrollArea.style.setProperty(
      '--sidebar-scroll-area-mask-opacity',
      String(maskOpacity)
    )
    setSidebarScrollAreaScrolled(scrollTop > 0)
  }

  function openSearchSessionsDialog(): void {
    if (!searchReturnFocusRef.current) {
      searchReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    setSearchSessionsDialogOpen(true)
  }

  function closeSearchSessionsDialog(): void {
    setSearchSessionsDialogOpen(false)
    restoreOverlayFocus(searchReturnFocusRef.current)
    searchReturnFocusRef.current = null
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      const modifierKeyPressed = hasAppModifier(event)
      const key = event.key.toLowerCase()

      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        !modifierKeyPressed
      ) {
        return
      }

      if (!event.shiftKey && key === AppShortcutKey.Settings) {
        event.preventDefault()
        onSettings()
        return
      }

      if (inert) {
        return
      }

      if (key === AppShortcutKey.NewSession && (event.shiftKey || !NEW_SESSION_REQUIRES_SHIFT)) {
        event.preventDefault()
        searchReturnFocusRef.current = null
        setSearchSessionsDialogOpen(false)
        void navigate({ to: '/' })
        return
      }

      if (
        event.shiftKey ||
        key !== AppShortcutKey.SearchSessions
      ) {
        return
      }

      event.preventDefault()
      openSearchSessionsDialog()
    }

    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [inert, navigate, onSettings])

  const logoSrc = theme === 'dark' ? DARK_THEME_LOGO_SRC : LIGHT_THEME_LOGO_SRC

  return (
    <aside id="app-sidebar" inert={inert} role={mobile ? 'dialog' : undefined}
      aria-modal={drawerOpen || undefined} aria-label={mobile ? 'Navigation' : undefined}
      className={clsx(
      'sidebar',
      expanded ? 'sidebar-expanded' : 'sidebar-collapsed',
      {
        'sidebar-closing': !mobile && sidebarClosing,
        'sidebar-content-collapsed': collapsed
      }
    )}
    onClickCapture={(event) => {
      if (drawerOpen && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
        event.target instanceof Element && event.target.closest('#app-sidebar a[href]')) {
        onDrawerClose()
      }
    }}
    onKeyDown={(event) => {
      if (drawerOpen && !searchSessionsDialogOpen && event.key === 'Escape' && !event.defaultPrevented &&
        event.target instanceof Node && event.currentTarget.contains(event.target)) {
        event.preventDefault()
        onDrawerClose()
      }
    }}
    onTransitionEnd={handleSidebarTransitionEnd}>
      <header className="sidebar-header">
        <div className="sidebar-logo-slot">
          <Logo
            src={logoSrc}
            width={96}
            height={36}
          />
          <div className="sidebar-logo-open-button">
            <Button
              iconName="sidebar-unfold"
              tone="muted"
              tooltipMessage="Open sidebar"
              tooltipPosition="right"
              onClick={() => updateSidebarExpanded(true)}
            />
          </div>
        </div>
        <div className="sidebar-controls">
          <SidebarUpdateControl updateSlot={updateSlot} />
          {mobile
            ? <div ref={drawerClose}>
              <Button iconName="sidebar-fold" tone="muted" ariaLabel="Close navigation" className="mobile-app-menu"
                onClick={onDrawerClose} />
            </div>
            : <Button iconName={sidebarExpanded ? 'sidebar-fold' : 'sidebar-unfold'} tone="muted"
              tooltipMessage={sidebarExpanded ? 'Close sidebar' : 'Open sidebar'}
              onClick={() => updateSidebarExpanded(!sidebarExpanded)} />}
        </div>
      </header>
      <Menu
        collapsed={collapsed}
        onSearchSessions={openSearchSessionsDialog}
        onSearchIntent={() => prefetchModule(loadSearchSessions)}
      />
      <div
        className={clsx('sidebar-scroll-area', {
          'sidebar-scroll-area-scrolled': sidebarScrollAreaScrolled
        })}
        ref={sidebarScrollAreaRef}
        onScroll={handleSidebarScroll}
      >
        <div className="sidebar-scroll-area-mask" aria-hidden="true" />
        <ScrollableMenu collapsed={collapsed} />
        <SessionList
          collapsed={collapsed}
          active={!mobile || drawerOpen}
          prefetchHistory={prefetchHistory}
          scrollElementRef={sidebarScrollAreaRef}
        />
      </div>
      {expanded && <div ref={setUpdateSlot} />}
      <button
        type="button"
        className="sidebar-collapsed-unfold-hit"
        aria-label="Open sidebar"
        onClick={() => updateSidebarExpanded(true)}
      />
      <SidebarFooter onInsights={onInsights} onSettings={onSettings} />
      <Dialog
        hideHeader
        open={searchSessionsDialogOpen}
        title="Search sessions"
        size="large"
        actions={[
          {
            label: 'Close',
            variant: 'secondary',
            onClick: closeSearchSessionsDialog
          }
        ]}
        onClose={closeSearchSessionsDialog}
      >
        <DeferredSearchSessions
          onSessionSelect={() => {
            searchReturnFocusRef.current = null
            setSearchSessionsDialogOpen(false)
            if (drawerOpen) {
              onDrawerClose()
            }
          }}
        />
      </Dialog>
    </aside>
  )
}
