import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
  notFound
} from '@tanstack/react-router'

import { AppLayout } from '@/layout/app-layout'
import { NotFoundPage } from '@/pages/not-found-page'
import { queryClient } from '@/query-client'
import { PROFILE_AUTH_QUERY_KEY } from '@/data/profile'
import {
  INSIGHTS_SESSIONS_PATH, INSIGHTS_SESSION_PATH, INSIGHTS_TURN_PATH, isInsightsTab, parseUsageBreakdownSearch
} from '@/layout/app-layout/dialog-navigation'
import { prefetchConversation, prepareConversationForNavigation } from '@/data/conversation-queries'
import {
  parseVibesPreviewSearch,
  VIBES_PREVIEW_PATH
} from '@/pages/vibes-preview-page/vibes-preview-search'

const rootRoute = createRootRoute({
  component: AppLayout,
  notFoundComponent: NotFoundPage
})

const NewSessionPage = lazyRouteComponent(() => import('@/pages/new-session-page/new-session-page'), 'NewSessionPage')

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): { workspace?: string } =>
    typeof search['workspace'] === 'string' ? { workspace: search['workspace'] } : {},
  component: NewSessionPage
})

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/session/$sessionId',
  beforeLoad: ({ params, preload }) => {
    const auth = queryClient.getQueryData<{ profile_name: string | null }>(PROFILE_AUTH_QUERY_KEY)
    if (auth?.profile_name) {
      if (preload) {
        void prefetchConversation(auth.profile_name, params.sessionId)
        return
      }
      prepareConversationForNavigation(auth.profile_name, params.sessionId)
    }
  },
  component: lazyRouteComponent(
    () => import('@/pages/session-page/session-page'),
    'SessionPage'
  )
})

const routeTree = rootRoute.addChildren([
  indexRoute,
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/index.html',
    beforeLoad: ({ search }) => {
      throw redirect({ to: '/', search, replace: true })
    }
  }),
  sessionRoute,
  createRoute({ getParentRoute: () => rootRoute, path: '/settings', component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/$section',
    beforeLoad: ({ params }) => validateSettingsPath(params), component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/settings/$section/$target',
    beforeLoad: ({ params }) => validateSettingsPath(params), component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/insights', component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/insights/$tab',
    beforeLoad: ({ params }) => {
      if (!isInsightsTab(params.tab)) {
        throw notFound()
      }
    }, component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: INSIGHTS_SESSIONS_PATH,
    validateSearch: parseUsageBreakdownSearch, component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: INSIGHTS_SESSION_PATH,
    validateSearch: parseUsageBreakdownSearch, component: NewSessionPage }),
  createRoute({ getParentRoute: () => rootRoute, path: INSIGHTS_TURN_PATH,
    validateSearch: parseUsageBreakdownSearch, component: NewSessionPage }),
  ...(import.meta.env.DEV
    ? [createRoute({
        getParentRoute: () => rootRoute,
        path: VIBES_PREVIEW_PATH,
        component: lazyRouteComponent(
          () => import('@/pages/vibes-preview-page/vibes-preview-page'),
          'VibesPreviewPage'
        ),
        validateSearch: parseVibesPreviewSearch
      })]
    : [])
])

async function validateSettingsPath({ section, target }: { section: string, target?: string }): Promise<void> {
  // Keep search labels and aliases out of the conversation startup bundle.
  const { isSettingsPath } = await import('@/data/settings-sections')

  if (section === 'general' && target === 'completion-sound') {
    throw redirect({ to: '/settings/$section/$target', params: { section, target: 'sounds' }, replace: true })
  }
  if (!isSettingsPath(section, target)) {
    throw notFound()
  }
}

export const router = createRouter({
  routeTree,
  defaultPreloadDelay: 100,
  basepath: import.meta.env.BASE_URL
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
