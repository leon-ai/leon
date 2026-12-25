import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const scenario: RealAgentScenario = {
  async run() {
    const { suggestSessionMessages } = await import('@/core/session-manager/session-starters')
    const { buildOwnerDocument, createEmptyOwnerProfile } = await import('@/core/context-manager/owner-profile')
    const { persistOwnerProfile } = await import('@/core/context-manager/owner-profile-sync')
    const owner = createEmptyOwnerProfile()
    const { signal } = new AbortController()

    owner.identity = ['Alex', 'sam@example.com']
    owner.familyAndRelationships = ['My sister is Evelyn']
    await persistOwnerProfile(owner, buildOwnerDocument(owner))
    const defaults = await suggestSessionMessages(signal, undefined, { apps: [] })
    const appSuggestions = await suggestSessionMessages(signal, undefined, { apps: ['GitKraken', 'Obsidian'] })
    assert.notDeepEqual(appSuggestions, defaults)
    assert.match(appSuggestions.map(({ message }) => message).join(' '), /GitKraken|Obsidian/i)

    owner.preferences = ['Enjoys drawing birds in watercolor']
    owner.workAndCareer = ['I teach third grade science']
    owner.owner_current_city = 'Vancouver'
    await persistOwnerProfile(owner, buildOwnerDocument(owner))
    const suggestions = await suggestSessionMessages(signal, undefined, { apps: ['Obsidian'] })
    const messages = suggestions.map(({ message }) => message)
    const text = messages.join(' ')
    assert.equal(new Set(messages).size, defaults.length)
    assert.match(text, /bird|watercolou?r|paint|sketch|science|third.grade|grade 3|Vancouver/i)
    assert.match(text, /Obsidian/i)
    assert.doesNotMatch(text, /Evelyn|sam@example.com/i)
    return { suggestions, appSuggestions }
  }
}

export default scenario
