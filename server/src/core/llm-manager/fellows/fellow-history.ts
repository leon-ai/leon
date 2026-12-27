import { constants } from 'node:fs'
import fs from 'node:fs/promises'

import Database from 'better-sqlite3'

// Bound local work independently of the much smaller excerpts sent to the model.
const MAX_HISTORY_BYTES = 4 * 1_024 * 1_024
const MAX_DATABASE_ROWS = 4_096
const CLAUDE_GENERATED = /^\s*<(?:command-|local-command-|system-reminder|task-notification|teammate-message|ide_|bash-|user-prompt-submit-hook)/u

// Select owner text only. Exclude responses, tool results, attachments and shared chats.
const QUERIES: Record<string, string> = {
  't3-code': `SELECT json_extract(m.payload_json, '$.text') AS content
    FROM orchestration_v2_projection_messages m JOIN orchestration_v2_projection_threads t USING(thread_id)
    WHERE m.role = 'user' AND m.streaming = 0 AND t.deleted_at IS NULL
      AND json_type(m.payload_json, '$.text') = 'text' ORDER BY m.rowid DESC`,
  hermes: `SELECT m.content FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.role = 'user' AND s.parent_session_id IS NULL
      AND (s.source = 'cli' OR (s.source = 'local' AND s.chat_type = 'dm'))
      AND m.active = 1 AND m._compressed_summary = 0 AND m.observed = 0 ORDER BY m.id DESC`,
  opencode: `SELECT json_extract(m.data, '$.text') AS content FROM session_message m
    WHERE m.type = 'user' AND json_valid(m.data) AND json_type(m.data, '$.text') = 'text'
    ORDER BY m.time_created DESC, m.rowid DESC`
}

const LEGACY_OPENCODE_QUERY = `SELECT json_extract(p.data, '$.text') AS content FROM part p JOIN message m ON m.id = p.message_id
    WHERE json_extract(m.data, '$.role') = 'user' AND json_extract(p.data, '$.type') = 'text'
      AND NOT coalesce(json_extract(p.data, '$.synthetic'), 0)
      AND NOT coalesce(json_extract(p.data, '$.ignored'), 0) ORDER BY p.rowid DESC`

function readDatabase(file: string, fellow: string): string[] {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    // Migrated databases can retain legacy tables. Only read the active format.
    const legacy = fellow === 'opencode' && !db.prepare(
      'SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = \'session_message\''
    ).get()
    const query = legacy ? LEGACY_OPENCODE_QUERY : QUERIES[fellow]
    const rows = db.prepare('SELECT content FROM (' + query + ' LIMIT ?) WHERE length(content) <= ?')
      .iterate(MAX_DATABASE_ROWS, MAX_HISTORY_BYTES)
    const messages = new Set<string>()
    let remaining = MAX_HISTORY_BYTES
    for (const row of rows) {
      const content = row['content']
      if (typeof content !== 'string' || !content.trim()) {
        continue
      }
      remaining -= Buffer.byteLength(content)
      if (remaining < 0) {
        break
      }
      messages.add(content.trim())
    }
    return [...messages]
  } finally {
    db.close()
  }
}

interface HistoryEntry {
  type?: string
  payload?: { type?: string, message?: string }
  session_id?: string
  text?: string
  message?: { role?: string, content?: unknown }
  isMeta?: boolean
  isSidechain?: boolean
  isCompactSummary?: boolean
  toolUseResult?: unknown
}

// Codex records the same prompt as a model input and a user event. Only the
// event contains the submitted message without injected workspace instructions.
function ownerMessage(entry: HistoryEntry, fellow: string): unknown {
  if (fellow === 'codex') {
    if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
      return entry.payload.message
    }
    return typeof entry.session_id === 'string' ? entry.text : undefined
  }
  if (entry.message?.role !== 'user') {
    return
  }
  if (fellow === 'pi' && entry.type === 'message') {
    return entry.message.content
  }
  if (fellow === 'claude-code' && entry.type === 'user' && !entry.isMeta &&
      !entry.isSidechain && !entry.isCompactSummary && !entry.toolUseResult) {
    const content = entry.message.content
    if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) {
      return
    }
    return content
  }
  return undefined
}

async function readHistoryTail(file: string, fellow: string, limit: number): Promise<string[]> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      return []
    }
    const buffer = Buffer.alloc(Math.min(limit, stat.size))
    const offset = stat.size - buffer.length
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    const messages = new Set<string>()
    for (const line of lines.slice(offset ? 1 : 0).reverse()) {
      try {
        const entry = JSON.parse(line)
        const content = ownerMessage(entry, fellow)
        const text = Array.isArray(content)
          ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text).join('\n')
          : content
        if (typeof text === 'string' && text.trim() &&
            (fellow !== 'claude-code' || !CLAUDE_GENERATED.test(text))) {
          messages.add(text.trim())
        }
      } catch {
        // A running fellow may still be appending its last entry.
      }
    }
    return [...messages]
  } finally {
    await handle.close()
  }
}

/**
 * Load owner messages newest first across the approved sessions of one fellow.
 */
export async function readFellowHistory(files: string[], fellow: string): Promise<string[]> {
  if (QUERIES[fellow] && files.length) {
    return readDatabase(files[0]!, fellow)
  }

  const messages: string[] = []
  let remaining = MAX_HISTORY_BYTES
  // Share the budget across sessions so one large rollout cannot hide every other prompt.
  for (const [index, file] of files.entries()) {
    const limit = Math.floor(remaining / (files.length - index))
    const { size } = await fs.lstat(file)
    for (const message of await readHistoryTail(file, fellow, limit)) {
      messages.push(message)
    }
    remaining -= Math.min(size, limit)
  }
  return messages
}
