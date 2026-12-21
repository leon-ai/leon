import type { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'

/**
 * Send the current snapshot immediately and coalesce changes while a slow client catches up.
 */
export function streamState(response: ServerResponse, source: { events: EventEmitter, state: unknown }): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
  let blocked = false
  let pending = false

  const send = (): void => {
    if (blocked) {
      pending = true
      return
    }
    // A false return still queues the entire snapshot. Replaying it on every
    // drain would loop forever for snapshots larger than the write buffer.
    blocked = !response.write(`data: ${JSON.stringify(source.state)}\n\n`)
  }
  const drain = (): void => {
    blocked = false
    if (pending) {
      pending = false
      send()
    }
  }

  source.events.on('change', send)
  response.on('drain', drain)
  response.once('close', () => {
    source.events.off('change', send)
    response.off('drain', drain)
  })
  send()
}
