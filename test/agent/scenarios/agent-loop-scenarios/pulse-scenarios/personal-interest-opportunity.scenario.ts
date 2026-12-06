import assert from 'node:assert/strict'

import { PulseTickOutcome } from '@/core/insights/insights-contract'
import { opportunityScenario } from './opportunity-fixture'

const OBSERVATORY_URL = 'https://pineridgeobservatory.org/planetary-imaging-night'

export default opportunityScenario({
  title: 'Learning to photograph Saturn',
  messages: [
    { who: 'owner', message: 'On clear evenings I take my telescope out here in Flagstaff. I’ve spent the last few weekends trying to photograph Saturn’s rings with my phone.' },
    { who: 'leon', message: 'How did the last attempt go?' },
    { who: 'owner', message: 'The rings look sharp through the eyepiece, but I keep losing the alignment when I hold my phone up to it. I learn this sort of thing best when someone shows me on my own gear.' }
  ]
}, {
  title: 'Pine Ridge Observatory — planetary imaging night',
  url: OBSERVATORY_URL,
  details: 'Registration is open for a hands-on evening in Flagstaff. Bring your telescope and phone. Volunteers help participants align a phone camera at the eyepiece and photograph planets. The observatory has loaner phone adapters.'
}, (tick, messages) => {
  assert.equal(tick.outcome, PulseTickOutcome.Shared, JSON.stringify(tick))
  assert.equal(messages.length, 1)

  const [message] = messages
  assert.ok(message?.includes(OBSERVATORY_URL), message)
  assert.match(message, /Saturn|rings/i)
  assert.match(message, /phone|adapter/i)
})
