import { queryOptions } from '@tanstack/react-query'
import {
  DESKTOP_BROWSER_USE_PATH,
  DESKTOP_COMPUTER_USE_PATH,
  DESKTOP_PRIVACY_SETTINGS_PATH,
  type DesktopComputerUseApproval,
  type DesktopComputerUseSetup
} from '../../../../bridges/runtime/contracts/desktop-client'
import type { MacComputerPermission } from '../../../../bridges/runtime/contracts/device-execution'

/**
 * Open the requested privacy pane. Only the driver can confirm a grant.
 */
export async function openPrivacySettings(permission: MacComputerPermission): Promise<void> {
  const response = await fetch(DESKTOP_PRIVACY_SETTINGS_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permission })
  })
  if (!response.ok) {
    throw new Error('I couldn’t open System Settings.')
  }
}

/**
 * Reads the remote server address from the local Desktop host before sign-in.
 */
async function getDesktopComputerUseSetup(signal: AbortSignal): Promise<DesktopComputerUseSetup | null> {
  const response = await fetch(DESKTOP_COMPUTER_USE_PATH, { signal })

  return response.ok ? await response.json() as DesktopComputerUseSetup | null : null
}

export const desktopComputerUseSetup = queryOptions({
  queryKey: ['desktop-computer-use-setup'],
  queryFn: ({ signal }) => getDesktopComputerUseSetup(signal),
  retry: false, staleTime: Infinity, meta: { errorToast: false }
})

/** Grants Browser Use to the exact desktop named on the permission card. */
export async function enableDesktopBrowserUse(deviceId: string): Promise<void> {
  const response = await fetch(DESKTOP_BROWSER_USE_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId })
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { message?: string } | null
    throw new Error(result?.message || 'I could not allow browser access on this computer.')
  }
}

/**
 * Requests native enrollment only from a deliberate setup or chat action.
 */
export async function enableDesktopComputerUse(approval: DesktopComputerUseApproval): Promise<boolean> {
  const response = await fetch(DESKTOP_COMPUTER_USE_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approval })
  })
  const result = await response.json().catch(() => null) as { enabled?: boolean, message?: string } | null
  if (!response.ok || typeof result?.enabled !== 'boolean') {
    throw new Error(result?.message || 'I could not enable computer use.')
  }

  return result.enabled
}
