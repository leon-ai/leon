import { useMutation, useQuery } from '@tanstack/react-query'
import { Button } from '@/components/button'
import { desktopComputerUseSetup, enableDesktopComputerUse, openPrivacySettings } from '@/data/desktop-computer-use'
import { isDesktopClient, platformOS } from '@/data/turn-client'
import { Surface } from '../../../../../aurora/src/v2/components/surface'
import { DesktopComputerUseApproval } from '../../../../../bridges/runtime/contracts/desktop-client'
import { MacComputerPermission } from '../../../../../bridges/runtime/contracts/device-execution'
import { TurnClientOS } from '../../../../../bridges/runtime/contracts/turn-client'

/**
 * Follow the live observation as macOS confirms each permission on the executing Mac.
 */
export function MacPermissionCard({ permission }: { permission: MacComputerPermission }) {
  const settings = useMutation({
    retry: false, meta: { errorToast: false }, mutationFn: () => openPrivacySettings(permission)
  })
  const direct = permission === MacComputerPermission.DirectCapture
  const accessibility = permission === MacComputerPermission.Accessibility
  const pane = accessibility ? 'Accessibility' : 'Screen & System Audio Recording'
  const action = !direct && isDesktopClient() && platformOS(navigator) === TurnClientOS.MacOS
    ? <Button variant="primary" loading={settings.isPending} disabled={settings.isPending}
        onClick={() => settings.mutate()}>Open System Settings</Button>
    : undefined

  return <Surface title="Computer access" footer={action}>
    <div role="status">
      {direct ? <p>I use CuaDriver to see the window I’m working in. Choose Allow in the macOS direct capture prompt to continue.</p> : <>
        <p>{accessibility ? 'I use CuaDriver to click and type on your Mac.' : 'I need to see the window I’m working in.'}</p>
        <p>In System Settings → Privacy &amp; Security → {pane}, turn on <strong>CuaDriver</strong>. I’ll continue automatically.</p>
      </>}
    </div>
    {settings.isError && <p role="alert">I couldn’t open System Settings. Please open it on the Mac I’m using.</p>}
  </Surface>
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
