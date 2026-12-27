import { useState } from 'react'

import { AccountSignIn } from '../../../../aurora/src/v2/components/account-sign-in/account-sign-in'
import { SIGN_IN_PROVIDERS, SignInState, type SignInProvider } from '../../../../aurora/src/v2/contracts/account-sign-in'
import type { Theme } from '@/theme'

const STATES = {
  [SignInState.Connecting]: 'Connecting',
  [SignInState.Connected]: 'Connected',
  [SignInState.Failed]: 'Failed'
}

/**
 * Exercise the standalone browser page without requesting consent or activating Desktop.
 */
export default function OAuthPreview({ theme }: { theme: Theme }) {
  const [provider, setProvider] = useState<SignInProvider>(SIGN_IN_PROVIDERS[0])
  const [state, setState] = useState(SignInState.Connected)

  return <div className="demo-stack">
    <h2>OAuth sign-in</h2>
    <div className="demo-controls">
      <label>Provider <select value={provider} onChange={(event) => setProvider(event.target.value as SignInProvider)}>
        {SIGN_IN_PROVIDERS.map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <label>State <select value={state} onChange={(event) => setState(event.target.value as SignInState)}>
        {Object.values(SignInState).map((stage) => <option key={stage} value={stage}>{STATES[stage]}</option>)}
      </select></label>
    </div>
    <section className="oauth-preview" aria-label="OAuth callback" data-theme={theme}>
      <AccountSignIn provider={provider} state={state} desktop />
    </section>
  </div>
}
