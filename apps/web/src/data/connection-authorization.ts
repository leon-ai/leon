import { CONNECTION_AUTHORIZATION_CHANNEL, CONNECTION_SETUP_MESSAGES,
  type ConnectionAuthorizationCompletion } from '../../../../aurora/src/contracts/connection-setup'
import { createUUID } from '@/utils/create-uuid'
import { DESKTOP_OAUTH_META_NAME, DESKTOP_OAUTH_PATH, getOAuthCompletionPath, isOAuthAuthorizationURL, OAUTH_ATTEMPT_TIMEOUT_MS } from '../../../../bridges/runtime/contracts/oauth-popup'

type AuthorizationOutcome = ConnectionAuthorizationCompletion['result'] | 'closed'

/**
 * Marks safe browser setup errors that contain no provider or credential data.
 */
export class ConnectionAuthorizationError extends Error {}

export interface ConnectionAuthorizationPopup {
  returnURL: string
  authorize: (url: string, signal: AbortSignal) => Promise<AuthorizationOutcome>
  dispose: () => void
}

function openSystemBrowserAuthorization(provider: string, id: string, returnURL: string): ConnectionAuthorizationPopup {
  const cancellation = new AbortController()

  return {
    returnURL,
    async authorize(url, signal): Promise<AuthorizationOutcome> {
      try {
        const response = await fetch(DESKTOP_OAUTH_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, provider, authorization_url: url }),
          signal: AbortSignal.any([signal, cancellation.signal])
        })
        if (response.ok) {
          const { outcome } = await response.json()
          if (['connected', 'failed', 'closed'].includes(outcome)) {
            return outcome
          }
        }
      } catch {
        signal.throwIfAborted()
        if (cancellation.signal.aborted) {
          return 'closed'
        }
      }
      throw new ConnectionAuthorizationError(CONNECTION_SETUP_MESSAGES.actionError)
    },
    dispose: (): void => cancellation.abort()
  }
}

/**
 * Reserve the popup during the click, before the server supplies its sign-in URL.
 * The provider must never receive access to the originating window.
 */
export function reserveAuthorizationWindow(): Window | null {
  let popup: Window | null = null
  try {
    popup = window.open('about:blank', '_blank', 'popup,width=560,height=720')
    if (popup) {
      popup.opener = null
      popup.document.title = 'Connect account'
    }
    return popup
  } catch {
    popup?.close()
    return null
  }
}

/**
 * Reserves a window during the owner gesture. A same-origin, per-attempt channel
 * survives provider isolation headers without granting the provider an opener.
 * Completion is only a refresh signal; the authenticated server owns status.
 */
export function openConnectionAuthorization(provider: string): ConnectionAuthorizationPopup {
  const id = createUUID()
  const returnURL = new URL(getOAuthCompletionPath('v1'), window.location.origin)
  returnURL.searchParams.set('popup_id', id)

  if (document.querySelector(`meta[name="${DESKTOP_OAUTH_META_NAME}"]`)) {
    return openSystemBrowserAuthorization(provider, id, returnURL.href)
  }

  const popup = reserveAuthorizationWindow()
  if (!popup) {
    throw new ConnectionAuthorizationError(CONNECTION_SETUP_MESSAGES.popupBlocked)
  }
  let channel: BroadcastChannel
  try {
    channel = new BroadcastChannel(`${CONNECTION_AUTHORIZATION_CHANNEL}${id}`)
  } catch {
    popup.close()
    throw new ConnectionAuthorizationError(CONNECTION_SETUP_MESSAGES.actionError)
  }
  const completion = Promise.withResolvers<AuthorizationOutcome>()
  let settled = false

  function dispose(result: AuthorizationOutcome = 'closed'): void {
    if (settled) {
      return
    }
    settled = true
    clearTimeout(timeout)
    channel.close()
    popup?.close()
    completion.resolve(result)
  }

  // Provider isolation can make a live popup look closed even after chat
  // regains focus. Wait for the callback, explicit cancellation or timeout.
  channel.onmessage = (event: MessageEvent<ConnectionAuthorizationCompletion>): void => {
    const value = event.data
    if (value?.id === id && value.provider === provider &&
      (value.result === 'connected' || value.result === 'failed')) {
      dispose(value.result)
    }
  }
  const timeout = setTimeout(dispose, OAUTH_ATTEMPT_TIMEOUT_MS)

  return {
    returnURL: returnURL.toString(),
    dispose,
    authorize: async (url, signal): Promise<AuthorizationOutcome> => {
      signal.throwIfAborted()
      if (settled || !isOAuthAuthorizationURL(url)) {
        dispose()
        throw new ConnectionAuthorizationError(CONNECTION_SETUP_MESSAGES.actionError)
      }
      const abort = (): void => dispose()
      signal.addEventListener('abort', abort, { once: true })
      try {
        popup.location.replace(url)
        const outcome = await completion.promise
        signal.throwIfAborted()

        return outcome
      } finally {
        signal.removeEventListener('abort', abort)
        dispose()
      }
    }
  }
}
