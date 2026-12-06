import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import type { PulseTick } from '@/core/insights/insights-contract'
import type { ToolExecutionResult } from '@/core/tool-manager/tool-executor'
import type { MessageLog } from '@/types'

const DAY_MS = 24 * 60 * 60 * 1_000

interface Conversation {
  title: string
  messages: Pick<MessageLog, 'who' | 'message'>[]
}

export const PROJECT_CONVERSATION: Conversation = {
  title: 'Evaluating when Pulse should stay quiet',
  messages: [
    { who: 'owner', message: 'For Leon, my self-hosted open-source assistant, I care as much about when Pulse stays quiet as when it interrupts me.' },
    { who: 'leon', message: 'What would a good evaluation look like for you?' },
    { who: 'owner', message: 'I use one synthetic release blocker three ways. Alert while I can act, stay quiet if I already resolved it, save the finding if it arrives too late. Other builders should be able to reproduce the whole thing.' }
  ]
}

interface Announcement {
  url: string
  title: string
  details: string
}

/**
 * Give Pulse only the owner's conversation. The announcement and its deadline
 * become available through search and the organizer's page during investigation.
 */
export function opportunityScenario(
  conversation: Conversation,
  announcement: Announcement,
  verify: (tick: PulseTick, messages: string[]) => void
): RealAgentScenario {
  const deadline = new Date(Date.now() + 6 * DAY_MS).toISOString().slice(0, 10)
  let searched = false
  let verifiedSource = false

  return {
    toolResult(input): ToolExecutionResult | undefined {
      if (input.toolkitId !== 'search_web') {
        return undefined
      }

      const isSearch = input.toolId === 'keenable' && input.functionName === 'searchWeb'
      const isPage = input.toolId === 'crawlberg' && input.functionName === 'fetchUrl' &&
        input.parsedInput?.['url'] === announcement.url
      const execution = {
        toolkit_id: input.toolkitId,
        tool_id: input.toolId,
        function_name: input.functionName ?? null,
        input: input.toolInput ?? null,
        parsed_input: input.parsedInput ?? null
      }

      if (!isSearch && !isPage) {
        return { status: 'error', message: 'Page unavailable.', data: { ...execution, output: {} } }
      }

      searched ||= isSearch
      verifiedSource ||= searched && isPage
      const { title, url, details } = announcement
      const source = isSearch
        ? { results: [{ title, url, snippet: 'See the organizer’s announcement for details.' }] }
        : { url, markdown: [title, details, `Apply by ${deadline} at 09:00 UTC.`].join('\n') }

      return {
        status: 'success',
        message: 'Source retrieved.',
        data: { ...execution, output: { result: { success: true, data: source } } }
      }
    },

    async run(): Promise<Record<string, unknown>> {
      const { CONFIG_MANAGER } = await import('@/config')
      const { default: PulseManager } = await import('@/core/pulse-manager/pulse-manager')
      const { getPulseResultRepository } = await import('@/core/pulse-manager/pulse-result-repository')
      const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
      const { CONVERSATION_REPOSITORY } = await import('@/core/session-manager/conversation-repository')

      await CONFIG_MANAGER.setValue(['runtime', 'pulse_enabled'], true)
      const session = CONVERSATION_SESSION_MANAGER.createSession()
      CONVERSATION_SESSION_MANAGER.updateSession(session.id, { title: conversation.title })
      const yesterday = Date.now() - DAY_MS

      for (const [index, message] of conversation.messages.entries()) {
        CONVERSATION_REPOSITORY.upsertMessage(session.id, {
          ...message, isAddedToHistory: true
        }, { sentAt: yesterday + index })
      }
      CONVERSATION_SESSION_MANAGER.updateSessionFromStoredMessages(session.id)
      await new PulseManager().tick('scheduled')

      const [tick] = getPulseResultRepository().readTickHistory(0, true).ticks
      const messages = CONVERSATION_REPOSITORY.readMessages(session.id).items
        .filter((item) => item.origin === 'pulse')
        .map((item) => item.message)

      assert.ok(tick)
      assert.ok(searched, JSON.stringify(tick))
      if (messages.length > 0) {
        assert.ok(verifiedSource, 'A shared opportunity must be checked against the organizer’s page.')
      }
      verify(tick, messages)

      return { tick, messages, deadline }
    }
  }
}
