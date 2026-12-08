import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace, runMaintainedTurn, scenarioWeather } from '../../scenario-fixture'

const CORRECTION = 'One correction while you check: I moved permanently from Oslo to Lyon. Update my home city and include my current home city in your weather answer.'
let deliverCorrection: (() => void) | undefined

const scenario: RealAgentScenario = {
  toolResult(input) {
    const weather = scenarioWeather(input)
    if (weather) {
      deliverCorrection?.()
    }

    return weather
  },
  async run(context) {
    return inScenarioWorkspace(context.profilePath, async (workspace) => {
      const { CONVERSATION_LOGGER } = await import('@/core')
      const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
      const { normalizeOwnerProfile, readOwnerProfileSync, writeOwnerProfile } = await import('@/core/context-manager/owner-profile')
      const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
      let consumed: Promise<boolean> | null = null

      await writeOwnerProfile(normalizeOwnerProfile({
        owner_current_city: 'Oslo', homeAndImportantPlaces: ['Lives in Oslo.']
      }))
      deliverCorrection = (): void => {
        if (consumed) {
          return
        }

        consumed = CONVERSATION_SESSION_MANAGER.queueAgentMessage(sessionId, async () => {
          await CONVERSATION_LOGGER.upsert({
            who: 'owner', message: CORRECTION, messageId: randomUUID(), isAddedToHistory: true
          }, { sessionId })

          return { role: 'user', content: CORRECTION }
        })
      }

      try {
        const turn = await runMaintainedTurn(context,
          'Check the current weather in Shenzhen and report the temperature.', workspace, sessionId)
        assert.equal(await consumed, true)
        const update = turn.executionHistory.find((entry) =>
          entry.function === 'structured_knowledge.context.updateOwnerProfile')
        assert.equal(update?.status, 'success')
        assert.match(update.observation, /Lyon/i)
        assert.match(turn.output, /Lyon/i)
        assert.match(turn.output, /18/)
        assert.equal(readOwnerProfileSync().owner_current_city, 'Lyon')

        return { turn }
      } finally {
        deliverCorrection = undefined
      }
    })
  }
}

export default scenario
