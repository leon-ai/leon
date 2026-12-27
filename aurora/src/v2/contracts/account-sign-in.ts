export const SIGN_IN_ASSET = 'account-sign-in.json'
export const SIGN_IN_PROVIDERS = ['ChatGPT', 'OpenRouter'] as const
export type SignInProvider = typeof SIGN_IN_PROVIDERS[number]

export enum SignInState {
  Connecting = 'connecting',
  Connected = 'connected',
  Failed = 'failed'
}

export const SIGN_IN_DETAILS = {
  [SignInState.Connecting]: 'I’m finishing your sign-in. Please keep this tab open.',
  [SignInState.Connected]: 'You can close this tab and return to Leon.',
  [SignInState.Failed]: 'Return to Leon and try signing in again.'
}
