import { useState } from 'react'
import { queryOptions, useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query'

import { useDialogNavigation } from '@/layout/app-layout/dialog-navigation'
import { queryClient } from '@/query-client'
import { requestAPI } from './api'
import type { ModelCatalog, ModelSelection } from './conversation'
import { conversationQueryOptions, type CachedConversation } from './conversation-queries'
import type { ModelChoice, ModelSettings, ModelProvider } from './model-catalog'
import { useProfile } from './profile'
import type { ConversationSession } from './sessions'

export interface ComposerModelBinding {
  selection: ModelSelection | undefined
  providers: readonly ModelProvider[] | undefined
  connect: (provider: ModelProvider) => void
  refresh: () => void
  loading: boolean
  pending: boolean
  update: (choice: ModelChoice, settings?: ModelSettings) => ModelSettings
  profile: string
  hasChanges: boolean
}

/**
 * Keep the composer and provider settings on one profile-scoped catalog.
 */
export function useModelCatalog(profile: string): UseQueryResult<ModelCatalog> {
  return useQuery(modelCatalogOptions(profile))
}

/**
 * Share the model catalog request with settings navigation.
 */
export function modelCatalogOptions(profile: string): ReturnType<typeof queryOptions<ModelCatalog>> {
  return queryOptions<ModelCatalog>({
    queryKey: ['models', profile],
    enabled: Boolean(profile),
    meta: { errorTitle: 'Could not load model options', profile },
    queryFn: ({ signal }) => requestAPI<ModelCatalog>('sessions/models', { signal })
  })
}

/**
 * Uses profile defaults for new sessions and persisted session overrides elsewhere.
 * Changes are serialized so a rapid selection cannot be saved out of order.
 */
export function useComposerModel(sessionId?: string, currentSelection?: ModelSelection): ComposerModelBinding {
  const profile = useProfile()
  const catalog = useModelCatalog(profile)
  const { open } = useDialogNavigation()
  const [draft, setDraft] = useState<ModelSelection>()
  // Existing sessions resolve their own defaults and overrides with history.
  const selection = draft ?? (sessionId ? currentSelection : catalog.data?.selection)
  const loading = catalog.isPending || Boolean(sessionId && !currentSelection)
  const mutation = useMutation({
    meta: { errorTitle: 'Model settings were not saved', profile },
    scope: { id: `model:${profile}:${sessionId ?? 'new'}` },
    mutationFn: (next: ModelSelection) => requestAPI<{ selection: ModelSelection, session: ConversationSession }>(
      `sessions/${encodeURIComponent(sessionId ?? '')}/model`, {
        method: 'PATCH', body: JSON.stringify({ provider: next.provider, model: next.model, ...next.settings })
      }
    ),
    onSuccess: ({ selection: saved, session }, next) => {
      if (sessionId) {
        queryClient.setQueryData<CachedConversation>(conversationQueryOptions(profile, sessionId).queryKey, (previous) => previous ? {
          ...previous, pages: previous.pages.map((page) => ({ ...page, selection: saved, session }))
        } : previous)
      }
      // An earlier save can finish while a newer selection is still queued.
      setDraft((current) => current === next ? undefined : current)
    },
    onError: (_error, next) => {
      setDraft((current) => current === next ? undefined : current)
    }
  })

  function update(choice: ModelChoice, settings?: ModelSettings): ModelSettings {
    const target = `${choice.provider.id}/${choice.model.model}`
    const session = sessionId
      ? queryClient.getQueryData<CachedConversation>(conversationQueryOptions(profile, sessionId).queryKey)?.pages[0]?.session
      : undefined
    const profileDefaults = catalog.data?.defaults[target] ?? { reasoning: 'auto' as const, speed: 'auto' as const }
    const defaults = currentSelection?.target === target ? currentSelection.settings
      : catalog.data?.selection.target === target ? catalog.data.selection.settings
        : { ...profileDefaults, ...session?.modelSettings?.[target] }
    const next = {
      provider: choice.provider.id, model: choice.model.model, target,
      settings: settings ?? defaults
    }
    setDraft(next)
    if (sessionId) {
      mutation.mutate(next)
    }

    return next.settings
  }

  return {
    selection,
    providers: catalog.data?.providers,
    refresh: catalog.refetch,
    connect: (provider) => open({ kind: 'settings', section: 'models', target: provider.id }),
    loading,
    pending: loading || mutation.isPending,
    update,
    profile,
    hasChanges: draft !== undefined
  }
}
