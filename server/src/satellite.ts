import { API_VERSION } from '@/constants'
import os from 'node:os'
import { once } from 'node:events'

import { io } from 'socket.io-client'

import ToolkitRegistry from '@/core/tool-manager/toolkit-registry'
import { createDesktopSatelliteExecution } from '@/core/satellite/desktop-satellite-execution'
import {
  SATELLITE_EVENTS,
  SATELLITE_PROTOCOL_VERSION,
  type SatelliteErrorPayload,
  type SatelliteToolProgressPayload,
  type SatelliteToolResultPayload
} from '@/core/satellite/types'
import {
  parseProfileCredential,
  readStoredProfileToken
} from '@/core/profile-runtime/profile-auth'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import { LEON_PROFILE_NAME } from '@/leon-roots'
import { LogHelper } from '@/helpers/log-helper'
import { NetworkHelper } from '@/helpers/network-helper'
import { buildSatelliteProcessTitle } from '@/core/satellite/satellite-process-title'
import { SATELLITE_CONTEXT_REFRESH_MS } from '@/core/satellite/satellite-context'
import { runOnSatellite } from '@/core/satellite/device-context'
import {
  DESKTOP_SATELLITE_ENV,
  DESKTOP_SATELLITE_READY,
  DESKTOP_SATELLITE_REJECTED,
  type DeviceGrant
} from '@@/bridges/runtime/contracts/device-execution'

const REMOTE_URL_ARGUMENT = '--url'
const PROFILE_TOKEN_ARGUMENT = '--token'
const DEVICE_ID_ARGUMENT = '--device-id'
const DEFAULT_SATELLITE_NAME = 'Leon Satellite'
let closeExecution: (() => Promise<void>) | undefined

function getArgumentValue(argumentName: string): string {
  const argumentIndex = process.argv.indexOf(argumentName)

  return argumentIndex >= 0
    ? String(process.argv[argumentIndex + 1] || '').trim()
    : ''
}

function getProfileCredential(): string {
  const explicitCredential =
    getArgumentValue(PROFILE_TOKEN_ARGUMENT) ||
    String(process.env['LEON_SATELLITE_PROFILE_TOKEN'] || '').trim()

  if (explicitCredential) {
    return explicitCredential
  }

  const localToken = readStoredProfileToken(LEON_PROFILE_NAME)

  return localToken ? `${LEON_PROFILE_NAME}:${localToken}` : ''
}

async function startSatellite(): Promise<void> {
  const remoteURL =
    getArgumentValue(REMOTE_URL_ARGUMENT) ||
    String(process.env['LEON_SATELLITE_REMOTE_URL'] || '').trim()
  const grant = process.env[DESKTOP_SATELLITE_ENV] === '1' && process.send
    ? (await once(process, 'message'))[0] as DeviceGrant : undefined
  const deviceCredential = grant?.credential
  const credential = parseProfileCredential(deviceCredential || getProfileCredential())

  if (!remoteURL) {
    throw new Error(
      `A remote Leon URL is required through ${REMOTE_URL_ARGUMENT} or LEON_SATELLITE_REMOTE_URL.`
    )
  }
  if (!credential) {
    throw new Error(
      `A profile token is required through ${PROFILE_TOKEN_ARGUMENT}, LEON_SATELLITE_PROFILE_TOKEN, or the active local profile.`
    )
  }

  const deviceId = grant?.id ||
    getArgumentValue(DEVICE_ID_ARGUMENT) ||
    String(process.env['LEON_SATELLITE_DEVICE_ID'] || '').trim() ||
    os.hostname()

  // A remote profile name never selects another profile on the local computer.
  const localProfile = grant ? LEON_PROFILE_NAME : credential.profileName
  process.title = buildSatelliteProcessTitle(localProfile, deviceId)

  const core = grant ? undefined : await import('@/core')
  const registry = core?.TOOLKIT_REGISTRY ?? new ToolkitRegistry()

  await runWithProfileContext(
    { profileName: localProfile },
    async () => {
      await registry.load()
    }
  )

  const manifest = runWithProfileContext({ profileName: localProfile }, () =>
    runOnSatellite(() => deviceCredential
      ? registry.getPairedDeviceManifest(grant?.tools)
      : registry.getSatelliteManifest())
  )
  const hostname = grant && new URL(remoteURL).hostname
  const localDesktop = hostname && (
    hostname === 'localhost' || hostname === '[::1]' || NetworkHelper.isLoopbackAddress(hostname)
  )
  const socket = io(remoteURL, {
    auth: deviceCredential ? {} : { token: credential.value },
    // Fastify forwards upgrades from secondary loopback listeners, but not Socket.IO polling.
    ...(localDesktop ? { transports: ['websocket', 'polling'], tryAllTransports: true } : {}),
    reconnection: true,
    autoConnect: false
  })

  let refreshingContext = false
  const publishContext = async (): Promise<void> => {
    if (!core || !socket.connected || refreshingContext) {
      return
    }

    refreshingContext = true
    const connectionId = socket.id
    try {
      await runWithProfileContext({ profileName: credential.profileName }, async () => {
        const filenames = runOnSatellite(() => registry.getSatelliteManifest())
          .flatMap((toolkit) => toolkit.context_files || [])
        const snapshot = await core.CONTEXT_MANAGER.getDeviceDiscoverySnapshot(filenames)
        if (socket.connected && socket.id === connectionId) socket.emit(SATELLITE_EVENTS.context, snapshot)
      })
    } catch (error) {
      LogHelper.warning(`Device discovery context unavailable: ${String(error)}`)
    } finally {
      refreshingContext = false
    }
  }
  const contextTimer = setInterval(() => void publishContext(), SATELLITE_CONTEXT_REFRESH_MS)
  contextTimer.unref()

  const onProgress = (payload: SatelliteToolProgressPayload): void => {
    const { progress } = payload
    const transport = progress.stream || progress.phase || progress.downloads?.length ? socket : socket.volatile
    transport.emit(SATELLITE_EVENTS.toolProgress, payload)
  }
  const onResult = (payload: SatelliteToolResultPayload): void => {
    if (socket.connected) {
      socket.emit(SATELLITE_EVENTS.toolResult, payload)
    }
  }
  const execution = grant
    ? createDesktopSatelliteExecution({ localProfile, manifest, onProgress, onResult })
    : (await import('@/core/satellite/satellite-executor')).createSatelliteExecutor({
      localProfile,
      remote: { url: remoteURL, baseURL: `${remoteURL.replace(/\/$/, '')}/api/${API_VERSION}`, token: credential.value },
      onProgress, onResult
    })
  closeExecution = execution.close
  if (isShuttingDown) {
    await closeExecution()
    socket.disconnect()
    return
  }

  socket.on('connect', () => {
    void runWithProfileContext(
      { profileName: localProfile },
      async () => {
        socket.emit(SATELLITE_EVENTS.init, {
          protocolVersion: SATELLITE_PROTOCOL_VERSION,
          ...(deviceCredential ? { deviceCredential } : { token: credential.value }),
          device: {
            id: deviceId,
            name: DEFAULT_SATELLITE_NAME,
            platform: process.platform
          },
          toolkits: deviceCredential ? manifest : runOnSatellite(() => registry.getSatelliteManifest())
        })
      }
    )
  })

  socket.on(SATELLITE_EVENTS.ready, () => {
    if (grant && process.connected) {
      process.send?.(DESKTOP_SATELLITE_READY)
    }
    void publishContext()
    LogHelper.title('Satellite')
    LogHelper.success(
      `Connected device ${deviceId} to profile ${credential.profileName}`
    )
  })

  socket.on(SATELLITE_EVENTS.cancelTool, execution.cancel)
  socket.on(SATELLITE_EVENTS.invokeTool, execution.invoke)
  // A reconnect cannot take ownership of an invocation from the old transport.
  socket.on('disconnect', execution.abort)

  socket.on(SATELLITE_EVENTS.error, (error: SatelliteErrorPayload) => {
    if (grant && process.connected) {
      process.send?.(DESKTOP_SATELLITE_REJECTED)
      socket.disconnect()
    }
    LogHelper.title('Satellite')
    LogHelper.error(error.message)
  })

  socket.on('connect_error', (error) => {
    LogHelper.title('Satellite')
    LogHelper.error(`Connection failed: ${error.message}`)
  })
  socket.connect()
}

process.title = 'leon-satellite'

let isShuttingDown = false

const shutDown = async (): Promise<void> => {
  if (isShuttingDown) {
    return
  }

  isShuttingDown = true
  await closeExecution?.()
  process.exit(0)
}

process.once('SIGINT', () => void shutDown())
process.once('SIGTERM', () => void shutDown())
if (process.env[DESKTOP_SATELLITE_ENV] === '1') {
  process.once('disconnect', () => void shutDown())
}

void startSatellite().catch((error: unknown) => {
  LogHelper.title('Satellite')
  LogHelper.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
