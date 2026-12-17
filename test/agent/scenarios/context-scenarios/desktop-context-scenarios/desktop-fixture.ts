import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import type { SatelliteToolInvocation, SatelliteToolResultPayload } from '@/core/satellite/types'

/**
 * Expose only the desktop controls served by the isolated scenario device.
 */
export async function withDesktopDevice<T>(
  functions: string[],
  execute: (input: SatelliteToolInvocation['input']) => SatelliteToolResultPayload['result'],
  run: () => Promise<T>
): Promise<T> {
  const { TOOLKIT_REGISTRY } = await import('@/core')
  const { SATELLITE_REGISTRY } = await import('@/core/satellite/satellite-registry')
  const { runWithSelectedDevice } = await import('@/core/satellite/device-context')
  const { getActiveProfileName } = await import('@/core/profile-runtime/profile-context')
  const profile = getActiveProfileName()
  const device = randomUUID()

  await TOOLKIT_REGISTRY.load()
  const manifest = TOOLKIT_REGISTRY.getPairedDeviceManifest(['computer_use.cua'])
  assert.equal(manifest.length, 1)
  const definition = manifest[0]!.tools['cua']!
  definition.functions = Object.fromEntries(functions.map((name) => [name, definition.functions[name]!]))

  const transport = {
    emit(_event: string, payload: unknown): void {
      const { invocationId, input } = payload as SatelliteToolInvocation
      SATELLITE_REGISTRY.handleResult(profile, device, { invocationId, result: execute(input) }, transport)
    }
  }

  TOOLKIT_REGISTRY.registerSatelliteTools(device, manifest, true)
  SATELLITE_REGISTRY.register({
    profileName: profile, device: { id: device, name: 'Studio', platform: process.platform },
    toolkits: manifest, transport
  })

  try {
    return await runWithSelectedDevice(device, () => {
      // An explicit profile binding takes precedence over the fixture device.
      assert.equal(TOOLKIT_REGISTRY.getToolDeviceSelection('computer_use', 'cua'), device,
        'The desktop scenario requires its isolated device. Use a profile without a computer_use.cua binding.')
      return run()
    })
  } finally {
    SATELLITE_REGISTRY.unregister(profile, device)
    TOOLKIT_REGISTRY.removeSatelliteTools(device)
  }
}
