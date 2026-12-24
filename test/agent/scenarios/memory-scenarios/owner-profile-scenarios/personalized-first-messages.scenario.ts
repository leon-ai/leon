import assert from 'node:assert/strict'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const scenario: RealAgentScenario = {
  async run() {
    const { homeSuggestions, tailorHomeSuggestions } = await import('@/core/onboarding/introduction')
    const memories = {
      interest: 'drawing birds in watercolor', work: 'I teach third grade science',
      city: 'Vancouver', email: 'sam@example.com', family: 'My sister is Evelyn'
    }

    const suggestions = await tailorHomeSuggestions(memories, ['Obsidian'], new AbortController().signal)
    const text = suggestions.join(' ')
    assert.notDeepEqual(suggestions, homeSuggestions(memories))
    assert.equal(new Set(suggestions).size, 3)
    assert.match(text, /bird|watercolou?r|paint|sketch|science|third.grade|grade 3|Vancouver/i)
    assert.match(text, /Obsidian/i)
    assert.doesNotMatch(text, /Evelyn|sam@example.com/i)
    const nameOnly = { name: 'Alex' }
    const defaults = homeSuggestions(nameOnly)
    const { signal } = new AbortController()
    assert.deepEqual(await tailorHomeSuggestions(nameOnly, [], signal), defaults)

    const appSuggestions = await tailorHomeSuggestions(nameOnly, ['GitKraken', 'Obsidian'], signal)
    assert.notDeepEqual(appSuggestions, defaults)
    assert.match(appSuggestions.join(' '), /GitKraken|Obsidian/i)
    return { suggestions, appSuggestions }
  }
}

export default scenario
