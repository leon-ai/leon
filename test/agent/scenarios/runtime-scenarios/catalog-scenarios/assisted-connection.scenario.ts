import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const scenario: RealAgentScenario = {
  async run() {
    const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
    const { handleConnectionSetup } = await import('@/core/connections/connection-setup')
    const { getOAuthClientSettings } = await import('@/core/connections/connection-catalog')
    const { CONNECTION_SETUP_TOOL_NAME } = await import('@/core/connections/connection-tool')
    const { buildAgentToolCatalog, runAgentLoop } = await import('@/core/llm-manager/llm-duties/react-llm-duty/agent-loop')
    const { ConnectionSetupActionId: Action, ConnectionSetupStep: Step } = await import('@@/aurora/src/contracts/connection-setup')

    for (const { provider, queued } of [
      { provider: 'music_audio.spotify', queued: false },
      { provider: 'communication.gmail', queued: true }
    ]) {
      const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
      const input = {
        provider, session_id: sessionId, callback_origin: 'http://localhost:1337', api_version: 'v1'
      }
      const added = await handleConnectionSetup({ ...input, action: Action.Install })
      const assisted = await handleConnectionSetup({ ...input, action: Action.StartSetup, state: added.view.state })
      const utterance = assisted.event?.methodParams.utterance
      assert.ok(utterance)
      const credentials = Object.fromEntries(assisted.view.fields.map(({ name }) => [name, randomUUID()]))

      // Exercise the real card, agent dispatch and encrypted store. Supply the
      // browser result locally so the scenario never registers a live application.
      const run = (session: string, allowSetup: boolean): ReturnType<typeof runAgentLoop> => {
        const pending = queued ? [{ role: 'user' as const, content: utterance }] : []
        const request = queued ? 'Connect my account.' : utterance

        return runAgentLoop({
          ownerRequest: { sessionId: session, utterance: request },
          transcript: [{ role: 'user', content: request }],
          drainOwnerMessages: async () => pending.splice(0),
          catalog: buildAgentToolCatalog(),
          async callModel(messages, tools) {
            const setup = tools.find((tool) => tool.function.name === CONNECTION_SETUP_TOOL_NAME)
            assert.equal(Boolean(setup), allowSetup)
            if (!setup || messages.some((message) => message.role === 'tool')) {
              return { textContent: 'Done.' }
            }
            const context = JSON.stringify(messages)
            assert.ok(context.includes(assisted.view.links[0]!.href))
            assert.ok(context.includes('http://127.0.0.1:1337/api/v1/connections/oauth/callback'))
            assert.ok(context.includes(assisted.view.details!.instructions[0]!))

            return {
              textContent: '',
              toolCalls: [{
                id: randomUUID(), type: 'function',
                function: {
                  name: setup.function.name,
                  arguments: JSON.stringify({ provider, method: 'oauth', credentials })
                }
              }]
            }
          },
          executeFunction: async () => assert.fail('Unexpected external tool call'),
          loadAgentSkill: async () => null,
          maxIterations: 2
        })
      }

      await run(CONVERSATION_SESSION_MANAGER.createSession().id, false)
      const result = await run(sessionId, true)
      for (const value of Object.values(credentials)) {
        assert.ok(!JSON.stringify(result).includes(value))
      }
      assert.deepEqual(await getOAuthClientSettings(provider), credentials)
      await run(sessionId, false)

      const refreshed = await handleConnectionSetup({ ...input, action: Action.Refresh, state: assisted.view.state })
      assert.equal(refreshed.view.state.step, Step.Choice)
      assert.equal(refreshed.view.fields.length, 0)
      assert.equal(refreshed.view.actions[0]?.id, Action.Connect)
      assert.equal(refreshed.authorization_url, undefined)
    }

    return { applicationSaved: true, ownerAuthorizationPending: true }
  }
}

export default scenario
