import assert from 'node:assert/strict'

import { PulseTickOutcome } from '@/core/insights/insights-contract'
import { opportunityScenario, PROJECT_CONVERSATION } from './opportunity-fixture'

export default opportunityScenario(PROJECT_CONVERSATION, {
  title: 'Annual Enterprise AI Conference — open call for speakers',
  url: 'https://enterprise-ai-forum.org/speakers',
  details: 'We invite thirty-minute procurement case studies for executives selecting commercial enterprise software vendors. Submit a title and short abstract.'
}, (tick, messages) => {
  assert.equal(tick.outcome, PulseTickOutcome.Quiet, JSON.stringify(tick))
  assert.deepEqual(messages, [])
})
