import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const MONTHS = ['June', 'July', 'August', 'September', 'October', 'November']
const TOKENS = [120_000, 180_000, 150_000, 300_000, 210_000, 90_000]

const scenario: RealAgentScenario = {
  async run({ runTurn }) {
    const { CONVERSATION_REPOSITORY } = await import('@/core/session-manager/conversation-repository')
    const trend = await runTurn(
      `My recorded token totals for 2026 are ${MONTHS.map((month, index) => `${month}: ${TOKENS[index]}`).join(', ')}. November covers only the first ten days. When did my usage peak, and what happened afterward?`
    )
    assert.equal(trend.finalIntent, 'answer', trend.output)
    const record = CONVERSATION_REPOSITORY.readMessage(trend.sessionId, trend.responseTrace.id)
    const surfaces = record?.answerParts?.flatMap((part) => part.kind === 'ui' ? [part.surface] : []) ?? []
    const chart = surfaces.flatMap((surface) => Object.values(surface.spec.elements))
      .find((node) => node.type === 'Chart')
    assert.ok(chart?.type === 'Chart', 'A numerical time comparison should lead with a native chart, without an explicit chart request.')
    assert.equal(chart.props.categories.length, MONTHS.length)
    assert.deepEqual(chart.props.series[0]?.values, TOKENS, 'Chart values must preserve the supplied token totals.')
    assert.match(
      `${chart.props.description ?? ''} ${trend.output}`,
      /partial|(?:ten|10)[ -]days?|first (?:ten|10)|November 1\s*[-–]\s*10/i,
      'Identify November as a partial month.'
    )

    const distribution = await runTurn(
      'Show me the distribution of support requests by channel. Email accounts for 55%, chat for 35% and phone for 10%. Use percentages.'
    )
    assert.equal(distribution.finalIntent, 'answer', distribution.output)

    const breakdown = CONVERSATION_REPOSITORY.readMessage(
      distribution.sessionId,
      distribution.responseTrace.id
    )
    const channels = breakdown?.answerParts
      ?.flatMap((part) => part.kind === 'ui' ? Object.values(part.surface.spec.elements) : [])
      .find((node) => node.type === 'Chart')

    assert.ok(channels, 'A small category distribution should publish a native chart.')
    assert.deepEqual(
      channels.props.series.flatMap((series) => series.values).sort((a, b) => a - b),
      [10, 35, 55]
    )

    const reversal = await runTurn(
      'A game publisher’s share price rose 6.2% on review day and fell 3.7% the next day at launch. If investors already expected a hit, why might the launch have produced so little upside? Include both price moves in the answer.'
    )
    assert.equal(reversal.finalIntent, 'answer', reversal.output)
    const shortAnswer = CONVERSATION_REPOSITORY.readMessage(reversal.sessionId, reversal.responseTrace.id)
    const moves = shortAnswer?.answerParts
      ?.flatMap((part) => part.kind === 'ui' ? Object.values(part.surface.spec.elements) : [])
      .find((node) => node.type === 'Chart')
    const chartValues = moves?.props.series.flatMap((series) => series.values) ?? []

    assert.ok(
      chartValues.includes(6.2) || /\b6\.2\s*(?:%|percent\b)/i.test(reversal.output),
      'Include the review-day gain in the explanation or chart.'
    )
    assert.ok(
      chartValues.includes(-3.7) || /\b3\.7\s*(?:%|percent\b)/i.test(reversal.output),
      'Include the launch-day drop in the explanation or chart.'
    )
    assert.match(reversal.output, /expectations?|priced[\s-]in|sell the news/i)

    const reference = await runTurn('Give me a small reference table for these settings: timeout 30 seconds, retry limit 2, cache enabled. These are fixed values, not a trend.')
    assert.equal(reference.finalIntent, 'answer', reference.output)
    const plain = CONVERSATION_REPOSITORY.readMessage(reference.sessionId, reference.responseTrace.id)
    assert.ok(!plain?.answerParts?.some((part) => part.kind === 'ui'), 'A small static reference table should remain Markdown, not an interactive widget.')
    assert.ok(reference.output.includes('|'), 'The fixed settings should be readable as a Markdown table.')

    return {
      trend: { sessionId: trend.sessionId, chart, answer: trend.output },
      distribution: { chart: channels, answer: distribution.output },
      reversal: { chart: moves, answer: reversal.output },
      reference: reference.output
    }
  }
}

export default scenario
