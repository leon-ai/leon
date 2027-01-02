import { useMatchRoute, useRouter, useRouterState } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'

import {
  INSIGHTS_INTERVALS, INSIGHTS_RANGES, type UsageBreakdownQuery, type UsageBreakdownScope
} from '../../../../../server/src/core/insights/insights-contract'

export const INSIGHTS_TABS = ['overview', 'sessions', 'context-window', 'repeated-queries', 'pulse', 'evaluations'] as const
export type InsightsTab = (typeof INSIGHTS_TABS)[number]
export const DEFAULT_SETTINGS_CATEGORY = 'general'
export const INSIGHTS_SESSIONS_PATH = '/insights/sessions'
export const INSIGHTS_SESSION_PATH = '/insights/sessions/$session'
export const INSIGHTS_TURN_PATH = '/insights/sessions/$session/turns/$turn'

type UsageDrilldownPages = Pick<UsageBreakdownQuery, 'page' | 'chartPage'>

export interface UsageDrilldownView extends UsageDrilldownPages {
  kind: 'insights'
  tab: 'sessions'
  scope: UsageBreakdownScope
  session?: string
  turn?: string
}

type UsageDrilldownTarget = { search: UsageBreakdownScope & UsageDrilldownPages } & (
  | { to: typeof INSIGHTS_SESSIONS_PATH }
  | { to: typeof INSIGHTS_SESSION_PATH, params: { session: string } }
  | { to: typeof INSIGHTS_TURN_PATH, params: { session: string, turn: string } }
)

type DialogTarget =
  | UsageDrilldownTarget
  | { to: '/insights/$tab', params: { tab: Exclude<InsightsTab, 'sessions'> } }
  | { to: '/settings/$section', params: { section: string } }
  | { to: '/settings/$section/$target', params: { section: string, target: string } }

export type DialogView =
  | { kind: 'settings', section: string, target?: string }
  | { kind: 'insights', tab: Exclude<InsightsTab, 'sessions'> }
  | UsageDrilldownView

/**
 * Keeps bookmarked usage filters compatible with the Insights API.
 */
export function parseUsageBreakdownSearch(search: Record<string, unknown>): UsageBreakdownScope & UsageDrilldownPages {
  const days = INSIGHTS_RANGES.find((range) => range === search['days'])
  const interval = INSIGHTS_INTERVALS.find((interval) => interval === search['interval'])
  const provider = search['provider']
  const model = search['model']
  const through = search['through']
  const bucket = search['bucket']
  const isPage = (value: unknown): value is number => typeof value === 'number' &&
    Number.isInteger(value) && value > 0 && value <= 100_000

  return {
    ...(days === undefined ? {} : { days }),
    ...(interval === undefined ? {} : { interval }),
    ...(typeof provider === 'string' && provider.length <= 256 ? { provider } : {}),
    ...(typeof model === 'string' && model.length <= 512 ? { model } : {}),
    ...(typeof through === 'number' && Number.isSafeInteger(through) && through >= 0 ? { through } : {}),
    ...(typeof bucket === 'number' && Number.isSafeInteger(bucket) && bucket >= 0 ? { bucket } : {}),
    ...(search['calendar'] === true ? { calendar: true } : {}),
    ...(isPage(search['page']) ? { page: search['page'] } : {}),
    ...(isPage(search['chartPage']) ? { chartPage: search['chartPage'] } : {})
  }
}

/**
 * Builds the same shareable location for links and masked dialog navigation.
 */
export function usageDrilldownTarget({ session, turn, scope, page, chartPage }: UsageDrilldownView): UsageDrilldownTarget {
  const search = { ...scope, ...(page ? { page } : {}), ...(chartPage ? { chartPage } : {}) }
  if (session !== undefined) {
    return turn === undefined
      ? { to: INSIGHTS_SESSION_PATH, params: { session }, search }
      : { to: INSIGHTS_TURN_PATH, params: { session, turn }, search }
  }

  return { to: INSIGHTS_SESSIONS_PATH, search }
}

/**
 * Only registered Insights tabs can open a dialog from a shared URL.
 */
export function isInsightsTab(tab: string): tab is InsightsTab {
  return INSIGHTS_TABS.includes(tab as InsightsTab)
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    leonDialog?: { view: DialogView, backgroundKey?: string, depth?: number }
  }
}

/**
 * Keep modified clicks and masked navigation on the same shareable URL.
 */
export function dialogTarget(next: DialogView): DialogTarget {
  if (next.kind === 'insights') {
    return next.tab === 'sessions'
      ? usageDrilldownTarget(next)
      : { to: '/insights/$tab', params: { tab: next.tab } }
  }

  return next.target
    ? { to: '/settings/$section/$target', params: { section: next.section, target: next.target } }
    : { to: '/settings/$section', params: { section: next.section } }
}

/**
 * Maps a shareable dialog path to its selected content. An in-app mask
 * preserves the real conversation route until the owner closes the dialog.
 */
export function useDialogNavigation(): {
  view: DialogView | undefined
  open: (next: DialogView, push?: boolean) => void
  close: () => void
} {
  const router = useRouter()
  const closing = useRef(false)
  // During a transition, matchRoute reads the last resolved path, so its
  // filters and history state must come from that location too.
  const location = useRouterState({ select: ({ status, resolvedLocation, location }) =>
    status === 'pending' ? resolvedLocation ?? location : location })
  const match = useMatchRoute()
  const masked = location.state.leonDialog
  const settingTarget = match({ to: '/settings/$section/$target', fuzzy: false })
  const settingSection = match({ to: '/settings/$section', fuzzy: false })
  const insightsTab = match({ to: '/insights/$tab', fuzzy: false })
  const usageTurn = match({ to: INSIGHTS_TURN_PATH, fuzzy: false })
  const usageSession = match({ to: INSIGHTS_SESSION_PATH, fuzzy: false })
  const usageSessions = match({ to: INSIGHTS_SESSIONS_PATH, fuzzy: false })
  // Direct links must pass the route's settings validation before showing the dialog.
  const routeReady = useRouterState({ select: ({ matches }) => matches.at(-1)?.status === 'success' })
  const directSettings = settingTarget || settingSection || match({ to: '/settings', fuzzy: false })
  let view: DialogView | undefined = masked?.view

  if (!view && directSettings && routeReady) {
    const section = settingTarget ? settingTarget.section : settingSection ? settingSection.section : DEFAULT_SETTINGS_CATEGORY
    const target = settingTarget ? settingTarget.target : undefined
    view = { kind: 'settings', section, ...(target ? { target } : {}) }
  } else if (!view && (usageTurn || usageSession || usageSessions)) {
    const { page, chartPage, ...scope } = parseUsageBreakdownSearch(location.search)
    view = { kind: 'insights', tab: 'sessions', scope,
      ...(usageTurn || usageSession || {}), ...(page === undefined ? {} : { page }),
      ...(chartPage === undefined ? {} : { chartPage }) }
  } else if (!view && (insightsTab || match({ to: '/insights', fuzzy: false }))) {
    const tab = insightsTab ? insightsTab.tab : 'overview'
    if (isInsightsTab(tab) && tab !== 'sessions') {
      view = { kind: 'insights', tab }
    }
  }
  const isOpen = Boolean(view)
  useEffect(() => {
    if (!isOpen) {
      closing.current = false
    }
  }, [isOpen])

  async function navigateTo(next: DialogView, push = false): Promise<void> {
    const target = dialogTarget(next)
    const replace = view !== undefined && !push
    const session = match({ to: '/session/$sessionId', fuzzy: false })
    const root = match({ to: '/', fuzzy: false })

    if (session || root) {
      const backgroundKey = masked?.backgroundKey ?? location.state['__TSR_key']
      const depth = masked ? (masked.depth ?? 1) + Number(push) : 1
      const state = { leonDialog: { view: next, depth, ...(backgroundKey ? { backgroundKey } : {}) } }
      const mask = { ...target, unmaskOnReload: true }
      if (session) {
        await router.navigate({ to: '/session/$sessionId', params: session, replace, state, mask, resetScroll: false })
      } else {
        const workspace = location.search['workspace']
        await router.navigate({ to: '/', search: typeof workspace === 'string' ? { workspace } : {},
          replace, state, mask, resetScroll: false })
      }
    } else {
      await router.navigate({ ...target, replace, resetScroll: false })
    }
  }

  function close(): void {
    if (closing.current) {
      return
    }
    closing.current = true
    if (masked && router.history.canGoBack()) {
      if (masked.depth && masked.depth > 1) {
        router.history.go(-masked.depth)
        return
      }

      const current = masked.view
      const initial: DialogView = current.kind === 'settings'
        ? { kind: 'settings', section: DEFAULT_SETTINGS_CATEGORY }
        : { kind: 'insights', tab: 'overview' }
      const alreadyInitial = current.kind === 'settings'
        ? current.section === DEFAULT_SETTINGS_CATEGORY && !current.target
        : current.tab === 'overview'
      // Keep the background entry intact and clear the deep dialog route so
      // Forward after an explicit dismissal opens a fresh dialog too.
      if (alreadyInitial) {
        router.history.back()
      } else {
        void navigateTo(initial).finally(() => {
          if (router.state.location.state.leonDialog) {
            router.history.back()
          }
        })
      }
    } else {
      void router.navigate({ to: '/', replace: true })
    }
  }

  return { view, open: (next, push) => void navigateTo(next, push), close }
}
