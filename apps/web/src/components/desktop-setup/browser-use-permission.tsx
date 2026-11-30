import { useContext, useRef } from 'react'
import { useMutation } from '@tanstack/react-query'
import { enableDesktopBrowserUse } from '@/data/desktop-computer-use'
import { ConversationDetailsContext } from '@/data/conversation-details'
import { useSendMessage } from '@/data/conversation-queries'
import { isDesktopClient } from '@/data/turn-client'
import { createUUID } from '@/utils/create-uuid'
import { Button } from '../../../../../aurora/src/v2/components/button/button'
import { Surface } from '../../../../../aurora/src/v2/components/surface'
import type { BrowserUsePermissionRequest } from '../../../../../bridges/runtime/contracts/desktop-client'

/** Renders a trusted Browser Use permission action in the conversation. */
export default function BrowserUsePermission({ deviceId, deviceName }: BrowserUsePermissionRequest) {
  const desktop = isDesktopClient()
  const owner = useContext(ConversationDetailsContext)
  const send = useSendMessage(owner?.sessionId ?? '')
  const canContinue = useRef(false)
  const continuationId = useRef<string | undefined>(undefined)
  canContinue.current = Boolean(owner?.latestOwnerMessageId && owner.messageId === `${owner.latestOwnerMessageId}:leon`)

  function continueRequest(): void {
    // Keep the ID if delivery is uncertain so retrying cannot create a second turn.
    continuationId.current ??= createUUID()
    send.mutate({ id: continuationId.current, query: 'Browser access is enabled. Please continue my request using Browser Use.' })
  }

  const approval = useMutation({ retry: false, meta: { errorToast: false },
    mutationFn: () => enableDesktopBrowserUse(deviceId),
    onSuccess: () => {
      // An older card can still grant access without resuming a superseded task.
      if (canContinue.current) {
        continueRequest()
      }
    } })
  const approved = approval.isSuccess
  const action = desktop && !approved
    ? <Button variant="primary" loading={approval.isPending} disabled={approval.isPending || !owner}
      onClick={() => approval.mutate()}>Allow browser access</Button>
    : send.isError ? <Button variant="primary" onClick={continueRequest}>Retry continuation</Button> : undefined

  return <Surface title="Browser access" footer={action}>
    {approved ? <p role="status">Browser access is enabled.{(send.isPending || send.isSuccess) && ' I’m continuing your request.'}</p>
      : <p>I need permission to use the configured browser on {deviceName}.</p>}
    {!desktop && <p>Open this conversation in Leon Desktop on that device to allow browser access.</p>}
    {approval.error && <p role="alert">{approval.error.message}</p>}
  </Surface>
}
