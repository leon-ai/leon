import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { readInferenceUsage } from '@/core/llm-manager/llm-usage/usage-ledger'
import { readTurnHistory } from '@/core/turn-lifecycle/observability/timing'
import { LogHelper } from '@/helpers/log-helper'
import { CONVERSATION_REPOSITORY } from './conversation-repository'
import type { SessionLogTurn } from './session-log-contract'
import type { ConversationSession } from './index'

const MESSAGE_PREVIEW_LENGTH = 280

/**
 * Merges saved exchanges and journal-only turns. The export consumes the same
 * filtered records in one pass regardless of how many turns were selected.
 */
export async function listSessionLogTurns(
  session: ConversationSession, signal?: AbortSignal,
  writeRecord?: (id: string, file: string, record: object) => Promise<void>
): Promise<SessionLogTurn[]> {
  const saved = CONVERSATION_REPOSITORY.readSavedTurns(session.id, MESSAGE_PREVIEW_LENGTH)
  const turns = new Map(saved.map((turn) => [turn.id, turn]))
  const query = { sessionId: session.id, from: session.createdAt }

  // A damaged line in a shared daily file must not block unrelated sessions.
  for (const [file, records] of [
    ['timing.jsonl', readTurnHistory(query, undefined, () => undefined)],
    ['usage.jsonl', readInferenceUsage(query, undefined, () => undefined)]
  ] as const) {
    for await (const record of records) {
      signal?.throwIfAborted()
      const id = record['turnId']
      if (typeof id !== 'string' || !id) {
        continue
      }

      const startedAt = Number(record['startedAt'])
      if (Number.isFinite(startedAt)) {
        const turn = turns.get(id)
        if (turn) {
          turn.startedAt = Math.min(turn.startedAt, startedAt)
        } else {
          const owner = CONVERSATION_REPOSITORY.readMessage(session.id, id, { summary: true })
          const message = owner?.who === 'owner' ? owner.message.slice(0, MESSAGE_PREVIEW_LENGTH) : ''
          turns.set(id, { id, startedAt, message })
        }
      }
      if (writeRecord) {
        await writeRecord(id, file, record)
      }
    }
  }

  return [...turns.values()].sort((a, b) => a.startedAt - b.startedAt)
}

/**
 * Stages only matching records and removes them when the download ends or is cancelled.
 */
export async function createSessionLogArchive(
  session: ConversationSession, turnIds: string[], signal?: AbortSignal
): Promise<Readable | null> {
  const tar = await import('tar')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-logs-'))
  // Never use request values or stored message IDs as filesystem paths.
  const selected = new Set(turnIds)
  const staging = new Map<string, string>()

  async function stageTurn(id: string): Promise<string> {
    let folder = staging.get(id)
    if (!folder) {
      folder = path.join(root, String(staging.size))
      await fs.mkdir(folder)
      staging.set(id, folder)
    }

    return folder
  }

  const cleanup = async (): Promise<void> => {
    await fs.rm(root, { recursive: true, force: true })
  }

  try {
    const turns = await listSessionLogTurns(session, signal, async (id, file, record) => {
      if (selected.has(id)) {
        await fs.appendFile(path.join(await stageTurn(id), file), `${JSON.stringify(record)}\n`)
      }
    })
    const directories: string[] = []
    for (const [index, { id }] of turns.entries()) {
      if (!selected.has(id)) {
        continue
      }

      signal?.throwIfAborted()
      const owner = CONVERSATION_REPOSITORY.readMessage(session.id, id)
      const answer = CONVERSATION_REPOSITORY.readMessage(session.id, `${id}:leon`)
      const directory = `turn-${index + 1}`
      const folder = await stageTurn(id)

      await fs.writeFile(path.join(folder, 'conversation.json'), JSON.stringify({
        turnId: id, owner: owner?.who === 'owner' ? owner : null, answer
      }, null, 2))
      await fs.rename(folder, path.join(root, directory))
      directories.push(directory)
    }

    if (directories.length !== selected.size) {
      await cleanup()
      return null
    }

    const stream = Readable.from(tar.create({ cwd: root, gzip: true, portable: true }, directories))
    stream.once('close', () => {
      void cleanup().catch((error) => LogHelper.warning(`Could not remove temporary session logs: ${String(error)}`))
    })
    return stream
  } catch (error) {
    await cleanup()
    throw error
  }
}
