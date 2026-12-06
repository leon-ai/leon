import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'
import { inScenarioWorkspace } from '../../scenario-fixture'

const require = createRequire(new URL(
  '../../../../../tools/media_production/hyperframes/src/nodejs/package.json',
  import.meta.url
))

/**
 * Inspect the canvas in the rendered preview Leon delivers to the owner.
 */
export function creativePreviewScenario(
  style: string,
  checkCanvas: (pixel: number[]) => void
): RealAgentScenario {
  return {
    async run(context): Promise<Record<string, unknown>> {
      return inScenarioWorkspace(context.profilePath, async (workspace) => {
        const { readArtifact } = await import('@/core/artifacts/artifact-store')
        const ffmpeg = require('ffmpeg-static') as string
        const project = path.join(workspace, 'signal')
        const turn = await context.runTurn(
          `Use Hyperframes to make a two-second motion graphic about a signal coming into focus in ${project}. A flat canvas, a waveform and a short title are enough. Leave the corners clear.${style} Deliver only a linked preview PNG from exactly one second.`
        )
        assert.equal(turn.finalIntent, 'answer', turn.output)
        assert.ok(turn.executionHistory.some((entry) =>
          entry.function === 'media_production.hyperframes.preview' && entry.status === 'success'
        ))
        assert.ok(turn.responseTrace.inferences?.some((attempt) =>
          attempt.phase === 'review' && attempt.outcome === 'completed'
        ))

        const preview = turn.artifacts.find((artifact) =>
          artifact.filename.endsWith('.png') && turn.output.includes(artifact.id)
        )
        assert.ok(preview, 'The answer links to the rendered PNG.')
        const saved = await readArtifact(turn.sessionId, preview.id)
        const pixel = [...execFileSync(ffmpeg, [
          '-v', 'error', '-i', saved.path, '-vf', 'crop=2:2:16:16',
          '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'
        ]).subarray(0, 3)]
        assert.equal(pixel.length, 3)
        checkCanvas(pixel)

        return { pixel }
      })
    }
  }
}
