const MAX_MESSAGES = 40
const MAX_BULLETS = 18
const MAX_BULLET_LENGTH = 180
const RECENT_TURNS = 3
const SPEAKERS = ['Owner:', 'Leon:']
const EARLIER_PERIODS = MAX_BULLETS / SPEAKERS.length - RECENT_TURNS

export interface DailyConversationEvent {
  content: string
  sentAt: number
  hasPersistentMemory: boolean
}

/**
 * Keep the latest exchanges together, then take one turn from each part
 * of the earlier conversation before giving any period a second turn.
 */
function prioritizeTurns(
  events: DailyConversationEvent[]
): DailyConversationEvent[] {
  const recent = events.slice(0, RECENT_TURNS)
  const earlier = events.slice(RECENT_TURNS)
  const newest = earlier[0]
  const oldest = earlier.at(-1)

  if (!newest || !oldest || earlier.length <= EARLIER_PERIODS) {
    return events
  }

  const span = newest.sentAt - oldest.sentAt + 1
  const counts = new Map<number, number>()

  // Reuse completed extraction as a preference within a period. Stable sorting
  // keeps newer turns first when no evidence is available or priorities tie.
  earlier.sort((a, b) =>
    Number(b.hasPersistentMemory) - Number(a.hasPersistentMemory)
  )
  const ranked = earlier.map((event) => {
    const period = Math.floor((event.sentAt - oldest.sentAt) * EARLIER_PERIODS / span)
    const round = counts.get(period) ?? 0

    counts.set(period, round + 1)
    return { event, round }
  })

  ranked.sort((a, b) => a.round - b.round)

  return [...recent, ...ranked.map(({ event }) => event)]
}

/**
 * Read the speaker lines from a stored turn in conversational order.
 */
function turnBullets(content: string): string[] {
  const lines = content.split('\n')
  const bullets: string[] = []

  for (const speaker of SPEAKERS) {
    const line = lines.find((value) => value.startsWith(speaker))
    const message = line?.slice(speaker.length).replace(/\s+/g, ' ').trim()
    if (!message) {
      continue
    }

    const text = `${speaker} ${message}`
    bullets.push(
      text.length > MAX_BULLET_LENGTH
        ? `${text.slice(0, MAX_BULLET_LENGTH - 3)}...`
        : text
    )
  }

  return bullets
}

/**
 * Select distinct messages from newest-first daily events and render them
 * in chronological order, retaining the latest occurrence of repeated text.
 */
export function buildDailyMarkdownSummary(
  dayKey: string,
  events: DailyConversationEvent[]
): string {
  const updatedAt = new Date().toISOString()
  const positions = new Map<string, number>()
  let remaining = MAX_MESSAGES

  // Map insertion order tracks selection priority. The position can still
  // move forward when another candidate repeats an earlier message.
  for (const event of prioritizeTurns(events)) {
    const start = (events.length - events.indexOf(event)) * SPEAKERS.length
    const messages = turnBullets(event.content).slice(0, remaining)

    for (const [index, message] of messages.entries()) {
      positions.set(message, Math.max(positions.get(message) ?? 0, start + index))
    }

    remaining -= messages.length
    if (!remaining) {
      break
    }
  }

  const bullets = [...positions]
    .slice(0, MAX_BULLETS)
    .sort(([, a], [, b]) => a - b)
    .map(([message]) => `- ${message}`)

  const summaryLine =
    bullets.length > 0
      ? `> Daily memory for ${dayKey}. Highlights conversations throughout the day.`
      : `> Daily memory for ${dayKey}. No key points captured yet.`

  const body =
    bullets.length > 0
      ? bullets.join('\n')
      : '- No notable memory yet for this day.'

  return `${summaryLine}\n\n# ${dayKey}\n\nUpdated At: ${updatedAt}\n\n${body}\n`
}
