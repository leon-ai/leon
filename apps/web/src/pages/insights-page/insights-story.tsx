import type { ReactNode } from 'react'

import { Button } from '@/components/button'
import { Icon } from '@/components/icon'
import { LLMProviderIcon } from '@/components/llm-provider-icon'
import { Loader } from '@/components/loader'
import { useInsightsLifetime } from '@/data/insights'
import { getModelProviderLabel } from '@/data/model-catalog'
import { formatTimeAgo } from '@/utils/format-date'
import { DurationFormat, formatToolDuration } from '@/utils/format-tool-duration'

import { formatMetric } from './insights-charts'

const FIRST_MEETING_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })

function StoryCard({ icon, children }: { icon: ReactNode, children: ReactNode }) {
  return <li className="insights-story-card">
    <span className="insights-story-icon">{icon}</span>
    <p>{children}</p>
  </li>
}

/**
 * Opens the overview with the profile's lifetime story, outside the usage filters.
 */
export function InsightsStory() {
  const { data, isPending, isError, refetch } = useInsightsLifetime()

  return <section className="insights-story" aria-label="Lifetime activity">
    {isPending && <Loader size="md" label="Loading our story…" />}
    {isError && <Button size="sm" onClick={() => void refetch()}>Retry loading our story</Button>}
    {data && <ul className="insights-story-cards">
      <StoryCard icon={<Icon name="cake-2-line" />}>
        {data.firstOwnerMessageAt === null ? 'I’m looking forward to our first chat.' : <>
          We first met <strong>{formatTimeAgo(data.firstOwnerMessageAt, data.through)}</strong>, on{' '}
          <time dateTime={new Date(data.firstOwnerMessageAt).toISOString()}>{FIRST_MEETING_DATE.format(data.firstOwnerMessageAt)}</time>.
        </>}
      </StoryCard>
      <StoryCard icon={<Icon name="chat-history-line" />}>
        {data.durationMs === 0 ? 'I’ll keep track of the time I spend on your queries.' : <>
          I spent <strong>{formatToolDuration(data.durationMs, DurationFormat.Compact)}</strong> working on your queries.
        </>}
      </StoryCard>
      <StoryCard icon={<Icon name="copper-coin-line" />}>
        {data.inputTokens === null ? 'I haven’t recorded any input tokens yet.' : <>
          I’ve been fed with <strong>{formatMetric(data.inputTokens)}</strong> input {data.inputTokens === 1 ? 'token' : 'tokens'}.
        </>}
      </StoryCard>
      <StoryCard icon={<Icon name="chat-smile-2-line" />}>
        {data.turns === 0 ? 'You haven’t sent me a query yet.' : <>
          You sent me <strong>{formatMetric(data.turns)}</strong> {data.turns === 1 ? 'query' : 'queries'}.
        </>}
      </StoryCard>
      <StoryCard icon={data.favoriteModel
        ? <LLMProviderIcon provider={data.favoriteModel.provider} />
        : <Icon name="cpu-line" />}>
        {data.favoriteModel === null ? 'I don’t have a go-to model yet.' : <>
          I used <strong>{data.favoriteModel.model}</strong> from{' '}
          <strong>{getModelProviderLabel(data.favoriteModel.provider)}</strong> most often.
        </>}
      </StoryCard>
      <StoryCard icon={<Icon name="user-community-line" />}>
        {data.activeDays === 0 ? 'I don’t have any days together to count yet.' : <>
          We worked together on <strong>{formatMetric(data.activeDays)}</strong> {data.activeDays === 1 ? 'day' : 'different days'}.
        </>}
      </StoryCard>
    </ul>}
  </section>
}
