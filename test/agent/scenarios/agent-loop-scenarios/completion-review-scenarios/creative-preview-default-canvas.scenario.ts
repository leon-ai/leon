import assert from 'node:assert/strict'

import { creativePreviewScenario } from './creative-preview'

export default creativePreviewScenario('', (pixel) => {
  assert.ok(
    pixel.every((channel) => channel <= 2) || pixel.every((channel) => channel >= 253),
    `Expected a black or white canvas, got ${pixel.join(', ')}.`
  )
})
