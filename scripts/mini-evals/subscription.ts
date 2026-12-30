import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { CHATGPT_CODEX_BASE_URL, CHATGPT_ORIGINATOR } from '@/core/llm-manager/llm-accounts/chatgpt-account-config'

const WEEK_MINUTES = 7 * 24 * 60
const QUOTA_TIMEOUT = 30_000
const REFRESH_MS = 15_000
const REQUEST_TIMEOUT = 180_000

interface Window {
  usedPercent: number
  windowDurationMins: number
  resetsAt: number
}

interface Limits {
  primary?: Window
  secondary?: Window
  limitId: string
}

/**
 * Only admit requests with a current weekly reading from the subscribed Codex account.
 */
export function weeklyRemaining(info: {
  ordinaryUsageAllowed: boolean
  rateLimitsByLimitId?: Record<string, Limits>
  rateLimits?: Limits
}): number {
  const limits = info.rateLimitsByLimitId?.['codex'] ?? info.rateLimits
  assert(info.ordinaryUsageAllowed && limits?.limitId === 'codex', 'Subscription unavailable')
  const windows = [limits.primary, limits.secondary].filter((item): item is Window => !!item)
  const weekly = windows.filter((item) => item.windowDurationMins === WEEK_MINUTES)
  assert(weekly.length === 1 && windows.every((item) =>
    Number.isFinite(item.usedPercent) && item.usedPercent >= 0 && item.usedPercent < 100 &&
    item.resetsAt * 1_000 > Date.now()), 'Invalid or exhausted Codex allowance')
  return 100 - weekly[0]!.usedPercent
}

async function readQuota(): Promise<number> {
  const child = spawn('codex', ['app-server'], {
    timeout: QUOTA_TIMEOUT, stdio: ['pipe', 'pipe', 'ignore']
  })
  const input = createInterface({ input: child.stdout })
  const send = (message: object): void => {
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  try {
    await once(child, 'spawn')
    send({ method: 'initialize', id: 1, params: { clientInfo: { name: 'leon-mini-evals', version: '1' } } })
    for await (const line of input) {
      const reply = JSON.parse(line)
      assert(!reply.error, 'Codex could not verify the allowance')
      if (reply.id === 1) {
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/rateLimits/read' })
      } else if (reply.id === 2) {
        return weeklyRemaining(reply.result)
      }
    }
    throw new Error('Codex quota reader stopped')
  } finally {
    input.close()
    child.kill()
  }
}

/**
 * Share one allowance check across all workers. A failed read stops the batch.
 */
export function allowance(floor: number) {
  assert(Number.isFinite(floor) && floor >= 0 && floor < 100)
  let checkedAt = 0
  let pending: Promise<number> | undefined
  let stopped = false
  return async (): Promise<number> => {
    assert(!stopped, 'Mini Evals paused')
    if (!pending || Date.now() - checkedAt > REFRESH_MS) {
      checkedAt = Date.now()
      pending = readQuota()
    }
    try {
      const remaining = await pending
      assert(remaining > floor, `Mini Evals paused at ${remaining}% remaining`)
      return remaining
    } catch (error) {
      stopped = true
      throw error
    }
  }
}

/**
 * Accept one route on a private Unix socket. The scenario never sees host credentials.
 */
export async function subscriptionRelay(
  socket: string, model: string, speed: string, admit: (() => Promise<number>) | undefined, hideChecks: () => Promise<void>
): Promise<{ close(): { tiers: string[], served: string[], requests: number } }> {
  const tiers = new Set<string>()
  const served = new Set<string>()
  let requests = 0
  let failure: unknown
  const server = createServer(async (req, res) => {
    try {
      assert(!failure && req.method === 'POST' && req.url === '/responses')
      const buffers = []
      for await (const chunk of req) {
        buffers.push(chunk)
      }
      const payload = JSON.parse(Buffer.concat(buffers).toString())
      assert(payload.model === model && payload.stream && !payload.store, 'Unexpected inference request')
      await hideChecks()
      requests += 1
      if (!admit) {
        res.writeHead(403).end()
        return
      }
      await admit()
      const file = path.join(process.env['CODEX_HOME'] || path.join(os.homedir(), '.codex'), 'auth.json')
      const { tokens } = JSON.parse(await fs.readFile(file, 'utf8'))
      assert(tokens?.access_token && tokens.account_id, 'Sign into Codex with your ChatGPT account')
      payload.service_tier = speed === 'fast' ? 'priority' : 'default'
      // External search is always supplied by the fixture, never by a hosted service.
      payload.tools = payload.tools?.filter((tool: { type: string }) => !tool.type.startsWith('web_search'))
      const abort = new AbortController()
      // Leon closes the consumer at response.completed, before upstream EOF.
      // Only a disconnect before that event should cancel the provider stream.
      let completed = false
      res.once('close', () => {
        if (!completed && !res.writableEnded) {
          abort.abort()
        }
      })
      const response = await fetch(`${CHATGPT_CODEX_BASE_URL}/responses`, {
        method: 'POST', redirect: 'error', body: JSON.stringify(payload),
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          'chatgpt-account-id': tokens.account_id, originator: CHATGPT_ORIGINATOR,
          'content-type': 'application/json', accept: 'text/event-stream'
        },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
      })
      assert(response.ok && response.body, `Subscription HTTP ${response.status}`)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let partial = ''
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        res.write(chunk)
        const lines = (partial + chunk).split('\n')
        partial = lines.pop()!
        for (const line of lines) {
          if (line.startsWith('data: {') && line.includes('response.completed')) {
            const event = JSON.parse(line.slice(6))
            if (event.type === 'response.completed') {
              completed = true
              tiers.add(event.response.service_tier ?? 'unknown')
              served.add(event.response.model ?? 'unknown')
            }
          }
        }
      }
      res.end()
    } catch (error) {
      failure ??= error
      if (!res.headersSent) {
        res.writeHead(403)
      }
      res.end()
    }
  })
  server.listen(socket)
  await once(server, 'listening')
  return {
    close(): { tiers: string[], served: string[], requests: number } {
      server.close()
      server.closeAllConnections()
      if (failure) {
        throw failure
      }
      return { tiers: [...tiers], served: [...served], requests }
    }
  }
}
