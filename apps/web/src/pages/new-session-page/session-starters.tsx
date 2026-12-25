import { useQuery } from '@tanstack/react-query'
import { useId, type CSSProperties } from 'react'

import { DEFAULT_STARTERS, type SessionStarter } from '../../../../../bridges/runtime/contracts/session-starters'
import { Button } from '@/components/button'
import { Icon } from '@/components/icon'
import { ScrollList } from '@/components/scroll-list'
import { requestStarters, starterQueryKey } from '@/data/starters'

const STARTER_CACHE_MS = 30 * 60_000

// Weight green more heavily to separate similarly bright teal, pink and violet
// shapes at icon size. The final row preserves the original alpha channel.
const STARTER_SHADING = `
  0.16 1.05 0 0 -0.16
  0.16 1.05 0 0 -0.16
  0.16 1.05 0 0 -0.16
  0    0    0 1  0
`

/**
 * Offer editable drafts without creating a session or moving focus on arrival.
 */
export function SessionStarters({ profile, workspaceId, onChoose }: {
  profile: string
  workspaceId: string | null
  onChoose: (message: string) => void
}) {
  const iconFilter = useId()
  const { data, isError } = useQuery({
    queryKey: [...starterQueryKey, profile, workspaceId],
    // Leave the query signal unused so generation can finish after navigation.
    queryFn: () => {
      const search = workspaceId ? '?workspace_id=' + encodeURIComponent(workspaceId) : ''
      return requestStarters<SessionStarter>('sessions/starters' + search)
    },
    meta: { profile, errorToast: false },
    // Keep suggestions cached while the owner writes a draft or browses other sessions.
    staleTime: STARTER_CACHE_MS,
    gcTime: STARTER_CACHE_MS,
    refetchOnWindowFocus: false,
    networkMode: 'always',
    retry: false
  })
  const suggestions = data ?? (isError ? DEFAULT_STARTERS : undefined)

  if (!suggestions?.length) {
    return null
  }

  return (
    <ScrollList className="session-starters">
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
        <filter id={iconFilter} colorInterpolationFilters="sRGB">
          <feColorMatrix values={STARTER_SHADING} result="shading" />
          <feFlood floodColor="var(--color-text-secondary)" result="tone" />
          <feComposite in="tone" in2="shading" operator="arithmetic" k2="0.4" k3="0.6" />
          <feComposite in2="SourceAlpha" operator="in" />
        </filter>
      </svg>
      <ul aria-label="Suggested messages" style={{ '--starter-filter': `url(#${iconFilter})` } as CSSProperties}>
        {suggestions.map(({ message, theme }, index) => (
          <li key={message} style={{ '--starter-index': index } as CSSProperties}>
            <Button icon={<Icon name={'starter-' + theme} />} onClick={() => onChoose(message)}>
              {message}
            </Button>
          </li>
        ))}
      </ul>
    </ScrollList>
  )
}
