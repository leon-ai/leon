import { AsyncLocalStorage } from 'node:async_hooks'

import {
  normalizeTurnAccentColor, TurnClientOS, TurnClientType, type TurnClient
} from '@@/bridges/runtime/contracts/turn-client'

const clientTypes = Object.values(TurnClientType)
const clientOSFamilies = Object.values(TurnClientOS)
const turnClient = new AsyncLocalStorage<TurnClient & { accentColor: string | undefined }>()

/**
 * Carries the originating client's validated metadata through asynchronous turn dispatch.
 */
export function runWithTurnClient<T>(type: unknown, os: unknown, execute: () => T, accentColor?: unknown): T {
  return turnClient.run({
    type: clientTypes.find((label) => label === type) ?? TurnClientType.Unknown,
    os: clientOSFamilies.find((label) => label === os) ?? TurnClientOS.Unknown,
    accentColor: normalizeTurnAccentColor(accentColor)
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
 * Returns the artifact accent captured by the client that initiated this turn.
 */
export function getTurnAccentColor(): string | undefined {
  return turnClient.getStore()?.accentColor
}
