import { request } from 'node:http'
import { Readable } from 'node:stream'

import { MODEL_ACCOUNT_STORE } from '@/core/llm-manager/llm-accounts'
import { CHATGPT_CODEX_BASE_URL, CHATGPT_CODEX_AUTH_FLOW } from '@/core/llm-manager/llm-accounts/chatgpt-account-config'
import { OpenAIResponsesTransport } from '@/core/llm-manager/llm-providers/openai/openai-responses-transport'

/**
 * Exercise Leon's subscription request formatting with a disposable connection.
 * Only the host can authenticate or admit inference. Local fixture HTTP stays local.
 */
export async function connectMiniEval(): Promise<void> {
  await MODEL_ACCOUNT_STORE.save({
    provider: 'openai.mini',
    auth_type: 'oauth',
    credentials: {
      auth_kind: 'chatgpt', auth_flow: CHATGPT_CODEX_AUTH_FLOW, access_token: 'fixture',
      chatgpt_account_id: 'fixture', expires_at: Date.now() + 3_600_000
    }
  })

  const dispatch = OpenAIResponsesTransport.prototype.fetch
  OpenAIResponsesTransport.prototype.fetch = function (input, init, observe, _transport, phase): Promise<Response> {
    return dispatch.call(this, input, init, observe, 'http', phase)
  }
  const original = globalThis.fetch
  globalThis.fetch = async (input, init): Promise<Response> => {
    if (String(input) !== `${CHATGPT_CODEX_BASE_URL}/responses`) {
      return original(input, init)
    }

    return new Promise<Response>((resolve, reject) => {
      const req = request({
        socketPath: '/relay', path: '/responses', method: 'POST', signal: init?.signal ?? undefined
      }, (res) => {
        resolve(new Response(Readable.toWeb(res) as ReadableStream, {
          status: res.statusCode ?? 502,
          headers: { 'content-type': res.headers['content-type'] ?? 'text/event-stream' }
        }))
      })
      req.on('error', reject)
      req.end(String(init?.body))
    })
  }
}
