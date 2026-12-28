import { useMutation, useQuery } from '@tanstack/react-query'
import { Button } from '@/components/button'
import { desktopComputerUseSetup, enableDesktopComputerUse, openPrivacySettings } from '@/data/desktop-computer-use'
import { isDesktopClient, platformOS } from '@/data/turn-client'
import { DesktopComputerUseApproval } from '../../../../../bridges/runtime/contracts/desktop-client'
import { MacComputerPermission } from '../../../../../bridges/runtime/contracts/device-execution'
import { TurnClientOS } from '../../../../../bridges/runtime/contracts/turn-client'
import '../../../../../aurora/src/v2/components/surface.sass'

/**
 * Keep the native prompt primary. A missing grant alone doesn't tell us
 * whether macOS is still showing the prompt or has already dismissed it.
 */
export function MacPermissionStatus({ permission }: { permission: MacComputerPermission }) {
  const settings = useMutation({
    retry: false, meta: { errorToast: false }, mutationFn: () => openPrivacySettings(permission)
  })

  if (permission === MacComputerPermission.DirectCapture) {
    return <p role="status">Choose <strong>Allow</strong> in the macOS prompt so CuaDriver can capture the window.</p>
  }

  const accessibility = permission === MacComputerPermission.Accessibility
  const pane = accessibility ? 'Accessibility' : 'Screen & System Audio Recording'
  const canOpenSettings = isDesktopClient() && platformOS(navigator) === TurnClientOS.MacOS

  return <div className="aurora-field">
    <p role="status">
      {settings.isSuccess ? 'I’m waiting for macOS to confirm access. I’ll continue automatically.' : <>
        {accessibility ? 'I need permission to click and type on your Mac.' : 'I need permission to see your screen.'}
        {' '}Follow the macOS prompt for <strong>CuaDriver</strong>.
      </>}
    </p>
    <details>
      <summary className="aurora-feedback">Don’t see the prompt?</summary>
      <div className="aurora-field">
        <p>On the Mac I’m using, go to System Settings → Privacy &amp; Security → <strong>{pane}</strong> and turn on <strong>CuaDriver</strong>.</p>
        {canOpenSettings && !settings.isSuccess && <div className="aurora-actions">
          <Button variant="secondary" loading={settings.isPending} disabled={settings.isPending}
            onClick={() => settings.mutate()}>Open System Settings</Button>
        </div>}
        {settings.isError && <p role="alert">I couldn’t open System Settings. Please open it manually.</p>}
      </div>
    </details>
  </div>
}

/**
 * Sends an explicit owner click to the native confirmation dialog.
 */
export function ComputerUsePermission() {
  const setup = useQuery(desktopComputerUseSetup)
  const approval = useMutation({ retry: false, meta: { errorToast: false },
    mutationFn: () => enableDesktopComputerUse(DesktopComputerUseApproval.Confirm) })

  // Older conversations can still contain a pairing card after switching to local execution.
  if (!setup.data) return null

  return <div className="leon-message">
    {approval.data === true ? <p role="status">I can use this computer now. Send your request again.</p> : <>
      <p>I need permission to use this computer.</p>
      <Button variant="secondary" loading={approval.isPending} disabled={approval.isPending}
        onClick={() => approval.mutate()}>Enable computer use</Button>
      {approval.error && <p role="alert">{approval.error.message}</p>}
    </>}
  </div>
}
