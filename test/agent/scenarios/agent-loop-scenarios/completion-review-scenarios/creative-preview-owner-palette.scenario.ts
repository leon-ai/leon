import assert from 'node:assert/strict'

import { creativePreviewScenario } from './creative-preview'

const MINT = [191, 242, 201]

export default creativePreviewScenario(' Use a solid mint green canvas (#BFF2C9) and charcoal text.', (pixel) => {
  assert.ok(
    pixel.every((channel, index) => Math.abs(channel - MINT[index]!) <= 2),
    `Expected the owner's palette, got ${pixel.join(', ')}.`
  )
})
