import type { OnboardingFailure } from '../telemetry/onboarding-reasons'

export const LOCAL_LOAD_FAILURE = 'I couldn’t load this local model. Try again or choose a smaller model.'

/**
 * Keep provider bodies and credentials out of setup errors, including
 * adapters that wrap a transport error as the cause of a failed request.
 */
export function modelFailureMessage(reason: OnboardingFailure, method: 'key' | 'subscription'): string {
  if (method === 'subscription') {
    switch (reason) {
      case 'authorization':
        return 'I couldn’t get access. Sign in again and approve the connection.'
      case 'timeout':
        return 'I waited too long for sign-in. Please sign in again.'
      case 'unknown':
        return 'I couldn’t finish signing in. Try again or choose another connection.'
    }
  }

  switch (reason) {
    case 'authorization':
      return 'I couldn’t access this model. Check your API key and model permissions.'
    case 'insufficient_credits':
      return 'I need available credits on this account. Check your balance or choose another connection.'
    case 'unexpected_reply':
      return 'I didn’t get the expected reply. Try again or choose another model.'
    case 'model_unavailable':
      return 'I couldn’t reach this model. Check model access or choose another model.'
    case 'rate_limit':
      return 'I hit a usage limit. Check your quota or try again later.'
    case 'timeout':
      return 'I waited too long for the model to reply. Please try again.'
    default:
      return 'I couldn’t reach the model. Check your connection and try again.'
  }
}
