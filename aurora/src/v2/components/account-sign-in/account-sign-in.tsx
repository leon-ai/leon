import { SIGN_IN_DETAILS, SignInState, type SignInProvider } from '../../contracts/account-sign-in'
import { Button } from '../button/button'
import { Loader } from '../loader/loader'
import { Status } from '../status/status'

import './account-sign-in.sass'

interface AccountSignInProps {
  provider: SignInProvider
  state: SignInState
  desktop: boolean
}

/**
 * The callback and gallery share the same markup. Only the verified browser
 * callback attaches a desktop URL to the return action.
 */
export function AccountSignIn({ provider, state, desktop }: AccountSignInProps) {
  const connected = state === SignInState.Connected

  return <div className="account-sign-in">
    <header>Leon AI</header>
    <div className="account-sign-in-heading">
      <h1>{provider}</h1>
      {state === SignInState.Connecting
        ? <Loader label="Connecting" />
        : <Status variant={connected ? 'success' : 'error'} label={connected ? 'Connected' : 'Sign-in failed'} />}
    </div>
    <p>{SIGN_IN_DETAILS[state]}</p>
    {connected && desktop && <Button variant="primary" renderLink={({ className, children }) => (
      <a className={className} role="link" tabIndex={0}>{children}</a>
    )}>Return to Leon</Button>}
  </div>
}
