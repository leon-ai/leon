import { AsyncLocalStorage } from 'node:async_hooks'

import {
  normalizeTurnAppearance, TurnClientOS, TurnClientType, type TurnAppearance, type TurnClient
} from '@@/bridges/runtime/contracts/turn-client'

const clientTypes = Object.values(TurnClientType)
const clientOSFamilies = Object.values(TurnClientOS)
const turnClient = new AsyncLocalStorage<TurnClient & { appearance: TurnAppearance }>()

/**
 * Carries the originating client's validated metadata through asynchronous turn dispatch.
 */
export function runWithTurnClient<T>(
  type: unknown,
  os: unknown,
  execute: () => T,
  appearance?: Parameters<typeof normalizeTurnAppearance>[0]
): T {
  return turnClient.run({
    type: clientTypes.find((label) => label === type) ?? TurnClientType.Unknown,
    os: clientOSFamilies.find((label) => label === os) ?? TurnClientOS.Unknown,
    appearance: normalizeTurnAppearance(appearance)
  }, execute)
}

/**
 * Returns the client that initiated this turn, including a fallback for older integrations.
 */
export function getTurnClient(): TurnClient {
  const client = turnClient.getStore()

  return client
    ? { type: client.type, os: client.os }
    : { type: TurnClientType.Unknown, os: TurnClientOS.Unknown }
}

/**
 * Returns the artifact palette captured by the client that initiated this turn.
 */
export function getTurnAppearance(): TurnAppearance {
  return turnClient.getStore()?.appearance ?? {}
}
