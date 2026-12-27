import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'

import { SessionStarters } from './session-starters'
import { QueryInput, type QueryInputHandle } from '@/components/query-input'
import { WorkspaceSelector } from '@/components/workspace-selector/workspace-selector'
import '@/components/workspace-dialog/workspace-dialog.sass'
import { RequestFeedback } from '@/components/request-feedback/request-feedback'
import { requestAPI } from '@/data/api'
import { PROFILE_AUTH_QUERY_KEY, useProfile } from '@/data/profile'
import { useComposerModel } from '@/data/composer-model'
import { conversationQueryOptions, useSendMessage } from '@/data/conversation-queries'
import type { ConversationSession } from '@/data/sessions'
import { useSessionSuggestionsEnabled } from '@/theme'
import { queryClient } from '@/query-client'
import { prefetchModule } from '@/utils/prefetch'
import { createUUID } from '@/utils/create-uuid'
import type { SendMessageInput } from '@/data/owner-attachments'
import { assertSendMessageActive, createSendMessageInput } from '@/data/owner-attachments'
import { LLMProviders } from '../../../../../server/src/core/llm-manager/inference-contract'

import '@/components/feed/feed-scrim.sass'
import './new-session-page.sass'

const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)'
const OPENAI_PRECONNECT_COOLDOWN_MS = 20_000
// HTTPS connections can expire before the composer has been idle for long.
const HTTP_PRECONNECT_COOLDOWN_MS = 3_000

export function NewSessionPage() {
  const navigate = useNavigate()
  const profile = useProfile()
  const { workspace } = useSearch({ strict: false })
  const workspaceId = workspace ?? null
  const model = useComposerModel()
  const suggestionsEnabled = useSessionSuggestionsEnabled()
  const composer = useRef<QueryInputHandle>(null)
  const [occupied, setOccupied] = useState(false)
  const [intent, setIntent] = useState(() => ({ sessionId: createUUID(), workspaceId }))
  const { sessionId } = intent
  const lastPreconnect = useRef<{ sessionId: string, target: string, at: number }>(undefined)
  const send = useSendMessage(sessionId)
  const create = useMutation({
    meta: { errorTitle: 'Could not start the session', profile },
    gcTime: 0,
    mutationFn: async (input: SendMessageInput) => {
      assertSendMessageActive(profile, input.signal)
      prefetchModule(() => import('@/components/markdown-content'))
      await requestAPI<{ session: ConversationSession }>('sessions?compact=true', {
        method: 'POST', body: JSON.stringify({ id: sessionId, ...(intent.workspaceId ? { workspace_id: intent.workspaceId } : {}) }),
        ...(input.signal ? { signal: input.signal } : {})
      })
      assertSendMessageActive(profile, input.signal)
      if (model.hasChanges && model.selection) {
        await requestAPI(`sessions/${sessionId}/model`, {
          method: 'PATCH', ...(input.signal ? { signal: input.signal } : {}), body: JSON.stringify({
            provider: model.selection.provider, model: model.selection.model, ...model.selection.settings
          })
        })
      }
      assertSendMessageActive(profile, input.signal)
      await queryClient.fetchInfiniteQuery(conversationQueryOptions(profile, sessionId))
      assertSendMessageActive(profile, input.signal)
      await send.mutateAsync(input)
    },
    onSuccess: (_data, input) => {
      // Auth can change before React unmounts the previous profile's composer.
      const current = queryClient.getQueryData<{ profile_name: string | null }>(PROFILE_AUTH_QUERY_KEY)
      if (!input.signal?.aborted && current?.profile_name === profile && intent.workspaceId === workspaceId) {
        transitionToSession()
      }
    }
  })

  useEffect(() => {
    if (intent.workspaceId !== workspaceId && !create.isPending) {
      // A submitted ID stays bound to its original context, including retries
      // after uncertain delivery. Choosing another workspace starts a new intent.
      setIntent({ sessionId: createUUID(), workspaceId })
      create.reset()
      send.reset()
    }
  }, [workspaceId, intent.workspaceId, create.isPending, create.reset, send.reset])

  function preconnectDraft(): void {
    const now = performance.now()
    const previous = lastPreconnect.current
    const selection = model.selection
    if (!selection || !selection.provider || intent.workspaceId !== workspaceId ||
      selection.provider === LLMProviders.LlamaCPP || selection.provider === LLMProviders.SGLang) {
      return
    }

    const cooldown = selection.provider === LLMProviders.OpenAI ? OPENAI_PRECONNECT_COOLDOWN_MS : HTTP_PRECONNECT_COOLDOWN_MS
    if (previous?.sessionId === sessionId && previous.target === selection.target && now - previous.at < cooldown) {
      return
    }

    lastPreconnect.current = { sessionId, target: selection.target, at: now }
    // The draft remains local while the server connects to the selected model.
    void requestAPI(`sessions/${sessionId}/preconnect`, {
      method: 'POST', body: JSON.stringify({ provider: selection.provider, model: selection.model })
    }).catch(() => {})
  }

  function transitionToSession(): void {
    const navigateToSession = () => navigate({
      to: '/session/$sessionId',
      params: { sessionId }
    })

    if (
      !('startViewTransition' in document) ||
      window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches
    ) {
      void navigateToSession()
      return
    }

    document.startViewTransition(navigateToSession)
  }

  return (
    <div className="new-session-page">
      <div className="feed-scrim" aria-hidden="true" />
      <div className="new-session-page-composer">
        <WorkspaceSelector value={workspaceId} onChange={(id) => void navigate({ to: '/', search: id ? { workspace: id } : {}, replace: true })}
          disabled={create.isPending} />
        <QueryInput workspaceId={workspaceId} ref={composer} onOccupancyChange={setOccupied} autoFocus introWave model={model} loading={create.isPending} canSubmit={!model.pending && intent.workspaceId === workspaceId}
          onDraftInput={preconnectDraft}
          onSubmit={(query, attachments, onUploadProgress, signal) => create.mutateAsync(createSendMessageInput(query, attachments, create.isError ? create.variables : undefined, onUploadProgress, signal))} />
        {profile && suggestionsEnabled && !occupied && (
          <SessionStarters profile={profile} workspaceId={workspaceId} onChoose={(message) => {
            composer.current?.suggest(message)
          }} />
        )}
        {(create.isError || create.isPaused) && (
          <RequestFeedback error={create.error} paused={create.isPaused}
            onRetry={() => create.variables && create.mutate(create.variables)} />
        )}
      </div>
    </div>
  )
}
