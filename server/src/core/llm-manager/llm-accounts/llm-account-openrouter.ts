import { createHash, randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'

import { classifyRequestFailure, RequestFailure } from '@/helpers/request-failure'
import type { ConnectionSummary } from '@/core/connections/connection-store'
import {
  getActiveProfileName,
  runWithProfileContext
} from '@/core/profile-runtime/profile-context'
import { getRequiredLLMProviderAccountConfig, OPENROUTER_SIGN_IN_LABEL } from '../llm-provider-account-configs'
import { getLLMModelCatalogEntries } from '../llm-model-catalog'
import { LLMProviders } from '../types'
import { readAccountSignInAssets, serveAccountSignInPage } from './account-sign-in-page'
import { MODEL_ACCOUNT_STORE, useModelAccount, type LLMAccountSignIn } from './index'

const PROVIDER_CONFIG = getRequiredLLMProviderAccountConfig(LLMProviders.OpenRouter)
const AUTHORIZE_URL = new URL('/auth', PROVIDER_CONFIG.baseURL).toString()
const CALLBACK_PATH = '/auth/callback'
const AUTH_TIMEOUT_MS = 600_000
const REQUEST_TIMEOUT_MS = 30_000

/**
 * Authorize Leon with OpenRouter PKCE. OpenRouter returns a dedicated API key,
 * which stays encrypted in the selected profile rather than the global .env.
 */
export async function startOpenRouterSignIn(
  accountID?: string,
  preferredModel = '',
  desktopScheme?: string,
  select = useModelAccount
): Promise<LLMAccountSignIn> {
  const profileName = getActiveProfileName()
  const previous = accountID
    ? await MODEL_ACCOUNT_STORE.getCredentials(accountID, undefined, false, false)
    : null

  if (accountID && (!previous || previous['auth_kind'] !== 'openrouter')) {
    throw new Error('I could not find that OpenRouter account. Use /connection ai.')
  }

  const assets = await readAccountSignInAssets()
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const cancellation = new AbortController()
  let resolve!: (summary: ConnectionSummary) => void
  let reject!: (error: Error) => void
  const complete: LLMAccountSignIn['complete'] = new Promise((success, failure) => {
    resolve = success
    reject = failure
  })
  void complete.catch(() => undefined)
  let consumed = false
  const timer = setTimeout(() => cancel('timeout'), AUTH_TIMEOUT_MS)
  const cancel = (reason: RequestFailure['reason'] = 'unknown'): void => {
    cancellation.abort()
    clearTimeout(timer)
    server.close()
    reject(new RequestFailure('OpenRouter sign-in ended. Use /connection ai connect openrouter to try again.', reason))
  }

  const server = http.createServer((request, response) => {
    const callback = new URL(request.url || '/', 'http://127.0.0.1')

    if (
      request.method !== 'GET' || callback.pathname !== CALLBACK_PATH ||
      callback.searchParams.get('state') !== state || consumed
    ) {
      serveAccountSignInPage(response, 'OpenRouter', assets)
      return
    }

    consumed = true
    const code = callback.searchParams.get('code')
    if (!code || callback.searchParams.has('error')) {
      serveAccountSignInPage(response, 'OpenRouter', assets)
      cancel('authorization')
      return
    }

    clearTimeout(timer)
    server.close()
    serveAccountSignInPage(response, 'OpenRouter', assets, complete, desktopScheme)

    void runWithProfileContext({ profileName }, async () => {
      const exchange = await fetch(`${PROVIDER_CONFIG.baseURL}/auth/keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          code_challenge_method: 'S256'
        }),
        signal: AbortSignal.any([
          cancellation.signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        ]),
        redirect: 'error'
      })
      if (!exchange.ok) {
        throw new RequestFailure('OpenRouter did not accept this sign-in.', classifyRequestFailure(exchange))
      }

      const token = await exchange.json() as { key?: string }
      if (typeof token.key !== 'string' || !token.key.trim()) {
        throw new Error('OpenRouter did not return an API key.')
      }

      const entries = getLLMModelCatalogEntries(PROVIDER_CONFIG.value)
      const model = String(previous?.['model'] || preferredModel) ||
        (entries.find((entry) => entry.recommended) || entries[0])?.model
      if (!model) {
        throw new Error('I could not find an OpenRouter model.')
      }

      cancellation.signal.throwIfAborted()
      const account = await MODEL_ACCOUNT_STORE.save({
        provider: accountID || `${PROVIDER_CONFIG.value}.${randomUUID()}`,
        auth_type: 'api_key',
        account_label: OPENROUTER_SIGN_IN_LABEL,
        credentials: { auth_kind: 'openrouter', api_key: token.key, model }
      })
      await select(account.provider, model)
      resolve(account)
    }).catch((error: unknown) => {
      reject(new RequestFailure(
        'I could not finish OpenRouter sign-in. Please try /connection ai connect openrouter again.',
        classifyRequestFailure(error)
      ))
    })
  })

  await new Promise<void>((ready, failure) => {
    server.once('error', (error) => {
      cancel()
      failure(error)
    })
    server.listen(0, '127.0.0.1', ready)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    cancel()
    throw new Error('I could not start the OpenRouter sign-in listener.')
  }

  const url = new URL(AUTHORIZE_URL)
  url.searchParams.set('callback_url', `http://127.0.0.1:${address.port}${CALLBACK_PATH}`)
  url.searchParams.set('state', state)
  url.searchParams.set('key_label', 'Leon AI')
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set(
    'code_challenge',
    createHash('sha256').update(verifier).digest('base64url')
  )

  return { url: url.toString(), complete, cancel }
}
