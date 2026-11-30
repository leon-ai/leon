import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { SOCKET_SERVER } from '@/core'
import { devicesPlugin } from '@/core/http-server/api/devices'
import { runWithTurnClient } from '@/core/leon-interface/turn-client'
import { runWithProfileContext } from '@/core/profile-runtime/profile-context'
import * as profilePaths from '@/core/profile-runtime/profile-paths'
import { showBrowserUsePermission } from '@/core/satellite/computer-use-permission'
import { bindConversationDevice, getSelectedDevice, runWithSelectedDevice } from '@/core/satellite/device-context'
import { authenticateDevice, grantDeviceBrowserAccess, pairDevice } from '@/core/satellite/device-pairing'
import { SATELLITE_REGISTRY } from '@/core/satellite/satellite-registry'
import type { SatelliteToolkitDefinition } from '@/core/satellite/types'
import { runWithConversationResponse, runWithConversationSession } from '@/core/session-manager/session-context'
import { BROWSER_USE_PERMISSION_WIDGET } from '@@/bridges/runtime/contracts/desktop-client'
import {
  BROWSER_USE_DEVICE_TOOL, COMPUTER_USE_DEVICE_TOOL, DEVICE_BROWSER_ACCESS_SEGMENT,
  DEVICE_CREDENTIAL_HEADER, ToolExecutionTarget
} from '@@/bridges/runtime/contracts/device-execution'
import { TurnClientOS, TurnClientType } from '@@/bridges/runtime/contracts/turn-client'

vi.mock('@/core', () => ({
  SOCKET_SERVER: { emitAnswerToChatClients: vi.fn() },
  TOOLKIT_REGISTRY: {
    getPairedDeviceManifest: (): SatelliteToolkitDefinition[] => [
      { id: 'browser_use', name: 'Browser Use', description: '', icon_name: 'window-line', tools: {} }
    ],
    getToolDeviceSelection: (): string | undefined => getSelectedDevice(),
    getToolExecutionTarget: (): ToolExecutionTarget => ToolExecutionTarget.Device,
    load: async (): Promise<void> => {}
  }
}))
vi.mock('@/helpers/profile-helper', () => ({ ProfileHelper: { isToolDisabled: (): boolean => false } }))

const PROFILE = 'browser-test'
const OWNER_TOKEN = 'owner-fixture-token'
let temporary: string
const profile = { profileName: PROFILE }

beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-browser-grant-'))
  const getProfilePaths = profilePaths.getProfilePaths
  vi.spyOn(profilePaths, 'getProfilePaths').mockImplementation((name) => {
    const paths = getProfilePaths(name)
    const root = path.join(temporary, paths.name)

    return { ...paths, root, dotEnv: path.join(root, '.env'), sessions: path.join(root, 'sessions') }
  })
  const paths = profilePaths.getProfilePaths(PROFILE)
  await fs.mkdir(paths.root, { recursive: true })
  await fs.writeFile(paths.dotEnv, 'LEON_PROFILE_TOKEN=' + OWNER_TOKEN)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  await fs.rm(temporary, { recursive: true, force: true })
})

it('requires the owner and the exact paired device before adding browser access', async () => {
  await runWithProfileContext(profile, async () => {
    const server = Fastify()
    await server.register(devicesPlugin, { apiVersion: 'test' })
    try {
      const device = await pairDevice('Studio Mac', [COMPUTER_USE_DEVICE_TOOL])
      const other = await pairDevice('Laptop', [COMPUTER_USE_DEVICE_TOOL])
      const approve = (id: string, credential: string, authorization?: string): ReturnType<typeof server.inject> => server.inject({
        method: 'POST', url: '/api/test/devices/' + id + DEVICE_BROWSER_ACCESS_SEGMENT,
        headers: { [DEVICE_CREDENTIAL_HEADER]: credential, ...(authorization ? { authorization } : {}) }
      })
      const owner = 'Bearer ' + PROFILE + ':' + OWNER_TOKEN
      expect((await approve(device.id, device.credential)).statusCode).toBe(401)
      expect((await approve(device.id, other.credential, owner)).statusCode).toBe(403)
      expect(authenticateDevice(device.credential)?.tools).toEqual([COMPUTER_USE_DEVICE_TOOL])

      const granted = [COMPUTER_USE_DEVICE_TOOL, BROWSER_USE_DEVICE_TOOL]
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await approve(device.id, device.credential, owner)
        expect(response.statusCode).toBe(200)
        expect(response.json()).toEqual({ tools: granted })
      }
      expect(authenticateDevice(device.credential)).toMatchObject({ id: device.id, tools: granted })
      expect(authenticateDevice(other.credential)?.tools).toEqual([COMPUTER_USE_DEVICE_TOOL])
    } finally {
      await server.close()
    }
  })
})

it('offers permission for the live conversation device until the grant is approved', async () => {
  await runWithProfileContext(profile, async () => {
    const device = await pairDevice('Studio Mac', [COMPUTER_USE_DEVICE_TOOL])
    const offer = (type: TurnClientType): boolean => runWithTurnClient(type, TurnClientOS.MacOS, () =>
      runWithConversationSession({ sessionId: 'studio' }, () =>
        runWithConversationResponse('inspect-browser', () => runWithSelectedDevice(device.id, () => {
          expect(bindConversationDevice(device.id)).toBe(true)
          return showBrowserUsePermission()
        }))))
    expect(offer(TurnClientType.Desktop)).toBe(false)
    SATELLITE_REGISTRY.register({
      profileName: PROFILE, device: { id: device.id, name: 'Studio Mac', platform: 'darwin' },
      toolkits: [], transport: { emit: vi.fn() }
    })
    try {
      for (const type of [TurnClientType.Desktop, TurnClientType.Web]) {
        expect(offer(type)).toBe(true)
        expect(SOCKET_SERVER.emitAnswerToChatClients).toHaveBeenLastCalledWith(expect.objectContaining({
          widget: BROWSER_USE_PERMISSION_WIDGET,
          componentTree: expect.objectContaining({ props: { deviceId: device.id, deviceName: 'Studio Mac' } })
        }))
      }
      expect(grantDeviceBrowserAccess(device.id, device.credential)).toContain(BROWSER_USE_DEVICE_TOOL)
      expect(offer(TurnClientType.Desktop)).toBe(false)
    } finally {
      SATELLITE_REGISTRY.unregister(PROFILE, device.id)
    }
  })
})
