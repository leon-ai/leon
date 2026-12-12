import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

import { OWNER_ATTACHMENT_SOURCE } from '@/core/owner-attachments/owner-attachment-contract'

import type { RealAgentScenario } from '../../../e2e/run-agent-provider-scenario'

const scenario: RealAgentScenario = {
  async run(context) {
    const { CONVERSATION_SESSION_MANAGER } = await import('@/core/session-manager')
    const { registerArtifact } = await import('@/core/artifacts/artifact-store')
    const { prepareStoredOwnerAttachments } = await import('@/core/owner-attachments/stored-owner-attachments')
    const sessionId = CONVERSATION_SESSION_MANAGER.createSession().id
    const clip = path.join(context.profilePath, 'clip.mp4')

    // Generate a silent fixture whose filename reveals nothing about the sequence.
    execFileSync('ffmpeg', [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=yellow:size=160x120:rate=8:duration=2',
      '-f', 'lavfi', '-i', 'color=blue:size=160x120:rate=8:duration=2',
      '-filter_complex', 'concat=n=2:v=1:a=0',
      '-c:v', 'mpeg4', clip
    ])
    const artifact = await registerArtifact({
      session_id: sessionId, source: OWNER_ATTACHMENT_SOURCE,
      path: clip, filename: 'clip.mp4', mime_type: 'video/mp4'
    })
    const prepared = await CONVERSATION_SESSION_MANAGER.runWithSession(sessionId, () =>
      prepareStoredOwnerAttachments(
        'What solid colors appear in this clip? Give their names in English in order of appearance.',
        sessionId, [artifact.id]
      )
    )
    const turn = await context.runTurn(prepared.query, sessionId, { files: prepared.files })

    assert.equal(turn.finalIntent, 'answer', turn.output)
    assert.match(turn.output.toLowerCase(), /yellow[\s\S]*blue/)
    assert.equal(turn.executionHistory.length, 0)

    return { turn }
  }
}

export default scenario
