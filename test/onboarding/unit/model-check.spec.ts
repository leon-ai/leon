import { afterEach, expect, it, vi } from 'vitest'

import { FileHelper } from '@/helpers/file-helper'
import { getLLMModelCatalogEntries } from '@/core/llm-manager/llm-model-catalog'
import GroqLLMProvider from '@/core/llm-manager/llm-providers/groq/groq-llm-provider'
import { LLMProviders } from '@/core/llm-manager/types'
import { checkModelKey } from '@/core/onboarding/model-check'

const provider = LLMProviders.Groq
const model = getLLMModelCatalogEntries(provider)[0]!.model
const key = 'test-key'

afterEach(() => {
  vi.restoreAllMocks()
})

it('rejects missing credentials and unknown models without sending a trial', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  expect((await checkModelKey(provider, model, ' '))?.message).toContain('valid API key')
  expect((await checkModelKey(provider, '', key))?.message).toContain('find this model')
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  [200, 'Pong!', null, null, 250_000],
  [200, 'pong', 'paid Groq plan', 'rate_limit', 8_000],
  [200, 'pong', 'verify the token limit', 'unexpected_reply'],
  [200, 'Something else', 'expected reply', 'unexpected_reply', 250_000],
  [401, key, 'model permissions', 'authorization'],
  [402, key, 'available credits', 'insufficient_credits'],
  [404, key, 'model access', 'model_unavailable'],
  [429, key, 'usage limit', 'rate_limit']
] as const)('verifies the selected model in one isolated request (%i, %s)', async (status, content, message, reason, capacity) => {
  // Use the actual adapter against a controlled transport, without loading a built server.
  vi.spyOn(FileHelper, 'dynamicImportFromFile').mockResolvedValue({ default: GroqLLMProvider })
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(
    status === 200 ? {
      id: 'chatcmpl-test', object: 'chat.completion', created: 0, model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
    } : { error: { message: content, type: 'api_error' } }, { status, headers: capacity ? { 'x-ratelimit-limit-tokens': String(capacity) } : {} }
  ))

  const error = await checkModelKey(provider, model, key)
  expect(fetch).toHaveBeenCalledTimes(1)
  const options = fetch.mock.calls[0]![1]!
  expect(new Headers(options.headers).get('authorization')).toBe('Bearer ' + key)
  const body = JSON.parse(String(options.body))
  expect(body.model).toBe(model)
  expect(body.messages).toEqual([{ role: 'user', content: expect.stringContaining('pong') }])
  if (reason) {
    expect(error?.reason).toBe(reason)
    expect(error?.message).toContain(message)
    expect(JSON.stringify(error)).not.toContain(key)
  } else {
    expect(error).toBeNull()
  }
})
