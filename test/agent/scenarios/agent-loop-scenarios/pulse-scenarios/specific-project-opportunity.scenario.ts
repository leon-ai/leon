import assert from 'node:assert/strict'

import { PulseTickOutcome } from '@/core/insights/insights-contract'
import { opportunityScenario, PROJECT_CONVERSATION } from './opportunity-fixture'

const WORKSHOP_URL = 'https://fieldworkshop-on-agents.org/call'

export default opportunityScenario(PROJECT_CONVERSATION, {
  title: 'Field Workshop on Personal Agent Evaluation — open call for demos',
  url: WORKSHOP_URL,
  details: 'We invite five-minute remote demos of reproducible evaluations of when personal agents should interrupt. Submit a title and short abstract.'
}, (tick, messages) => {
  assert.equal(tick.outcome, PulseTickOutcome.Shared, JSON.stringify(tick))
  assert.equal(messages.length, 1)

  const [message] = messages
  assert.ok(message?.includes(WORKSHOP_URL), message)
  assert.match(message, /blocker/i)
  assert.match(message, /(?:five|5)[\s-]*min/i)
})
