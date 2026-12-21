import { setTimeout as delay } from 'node:timers/promises'

import { UpdatePhase, type UpdateSnapshot, type UpdateState } from '../../../bridges/runtime/contracts/updates'
import { UPDATE_SETUP_TIMEOUT_MS } from '../../../bridges/runtime/contracts/update-status.js'
import { supportsCore } from './compatibility.js'
import type { DesktopUpdater } from './updates.js'

const REQUEST_TIMEOUT_MS = 3_000
const RESTART_TIMEOUT_MS = 120_000
const RESTART_POLL_MS = 500

/**
 * Only the managed, local server may authorize a cold-launch installation.
 * A missing idle signal, an offline feed or a changed receipt defers to the UI.
 */
export async function installOnLaunch({ server, credential, updater, prepared, readReceipt, launchedAt, signal, status }: {
  launchedAt: number
  server: string
  credential: string | undefined
  updater: DesktopUpdater
  prepared: UpdateState | null
  readReceipt: () => Promise<UpdateState | null>
  signal: AbortSignal
  status: (state: UpdateState) => void
}): Promise<string | undefined> {
  const headers = credential ? { authorization: 'Bearer ' + credential } : undefined
  const request = async (apply = false): Promise<UpdateSnapshot | undefined> => {
    try {
      const url = new URL('/api/v1/updates' + (apply ? '/apply' : ''), server)
      const response = await fetch(url, {
        method: apply ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        headers: { ...headers, ...(apply && { 'content-type': 'application/json' }) },
        ...(apply && { body: JSON.stringify({ id: prepared?.id, tag: prepared?.tag }) })
      })
      if (response.ok) {
        return await response.json() as UpdateSnapshot
      }
    } catch {
      // The HTTP server is unavailable briefly as the supervisor switches versions.
    }
    return
  }

  const native = updater.preparedVersion
  // The protocol comes from the verified archive. Older receipts need a
  // manual restart through the gateway's compatibility check.
  if (prepared && (prepared.phase !== UpdatePhase.Ready || !prepared.tag || prepared.requiredReason ||
    !prepared.readyAt || prepared.readyAt >= launchedAt || prepared.desktopProtocolVersion === undefined)) {
    return
  }
  if (native && (prepared && native !== prepared.version || !await updater.restore())) {
    return
  }
  const pairedUpgrade = prepared && !supportsCore({
    version: prepared.version, desktop_protocol_version: prepared.desktopProtocolVersion
  })
  if (pairedUpgrade && (!native || prepared.tag !== 'v' + native ||
    !updater.supportsPreparedServer(native, prepared.desktopProtocolVersion!))) {
    return
  }
  const snapshot = await request()
  if (snapshot?.busy !== false || signal.aborted) {
    return
  }
  if (!prepared) {
    // Avoid splitting a combined update while the server is still downloading.
    return native && !snapshot.check?.release && (!snapshot.state || snapshot.state.phase === UpdatePhase.Completed)
      ? native : undefined
  }
  if (snapshot.state?.id !== prepared.id || snapshot.state.phase !== UpdatePhase.Ready || snapshot.state.requiredReason ||
    snapshot.state.version !== prepared.version || snapshot.state.tag !== prepared.tag) {
    return
  }

  const result = await request(true)
  if (result?.state?.id !== prepared.id || result.state.phase !== UpdatePhase.Scheduled) {
    return
  }
  status(result.state)
  const deadline = Date.now() + UPDATE_SETUP_TIMEOUT_MS + RESTART_TIMEOUT_MS
  while (Date.now() < deadline) {
    await delay(RESTART_POLL_MS, undefined, { signal })
    // Across a protocol change only the local supervisor receipt remains compatible.
    const current = pairedUpgrade ? undefined : await request()
    const state = pairedUpgrade ? await readReceipt() : current?.state
    // During shutdown the HTTP server is offline. Use the receipt for display
    // only, keeping the existing live readiness and idle checks for activation.
    const progress = pairedUpgrade || current ? state : await readReceipt().catch(() => null)
    if (progress?.id === prepared.id) {
      status(progress)
    }
    if (state?.id === prepared.id) {
      if (state.phase === UpdatePhase.Completed && state.version === prepared.version) {
        return pairedUpgrade || current?.busy === false ? native ?? undefined : undefined
      }
      if (state.phase === UpdatePhase.Failed) {
        return
      }
    }
  }
  throw new Error('My server update is taking longer than expected. Retry when my server is ready.')
}
