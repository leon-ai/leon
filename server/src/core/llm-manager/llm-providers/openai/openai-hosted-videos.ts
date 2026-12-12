import { createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { createOpenAI } from '@ai-sdk/openai'
import type {
  LanguageModelV4CallOptions,
  FilesV4,
  FilesV4UploadFileCallOptions,
  FilesV4UploadFileResult,
  LanguageModelV4FilePart
} from '@ai-sdk/provider'

import { OPENAI_VIDEO } from './openai-policy'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getActiveConversationSessionId } from '@/core/session-manager/session-context'
import {
  OWNER_ATTACHMENT_FORMATS,
  OWNER_ATTACHMENT_SOURCE
} from '@/core/owner-attachments/owner-attachment-contract'

const FILE_TTL_SECONDS = 3_600
const EXPIRY_MARGIN_MS = 60_000
const DELETE_TIMEOUT_MS = 10_000

/**
 * Resolve only a trusted session artifact. Never interpret an attachment's
 * filename or a provider-generated path as permission to open a local file.
 */
async function videoData(
  part: LanguageModelV4FilePart,
  sessionId: string | null
): Promise<FilesV4UploadFileCallOptions['data']> {
  if (part.data.type === 'data') {
    return part.data
  }

  const id = part.data.type === 'reference' && part.data.reference['leon']
  if (!sessionId || !id) {
    throw new Error('I could not resolve the video in this session.')
  }

  const { readArtifact } = await import('@/core/artifacts/artifact-store')
  const { artifact, path } = await readArtifact(sessionId, id)
  if (artifact.source !== OWNER_ATTACHMENT_SOURCE || artifact.mime_type !== part.mediaType ||
    artifact.size_bytes > OPENAI_VIDEO.maxBytes) {
    throw new Error('I cannot upload this video to OpenAI.')
  }

  const source = await openAsBlob(path)
  if (!source.size || source.size !== artifact.size_bytes) {
    throw new Error('The attached video has changed. Please attach it again.')
  }

  return { type: 'stream', stream: source.stream() }
}

/**
 * Reuse uploads for agent iterations, review and reconnects within one
 * provider binding. Remote IDs never enter durable session transcripts.
 */
export class OpenAIHostedVideos {
  private readonly uploads = new Map<string, {
    result: Promise<FilesV4UploadFileResult>
    expiresAt: number
  }>()

  private files: FilesV4 | undefined

  constructor(private readonly apiKey: string, private readonly baseURL: string) {
  }

  /**
   * Resolve videos after filtering the transcript. Multipart uploads bypass
   * the JSON-only Responses transport and use the same endpoint and key.
   */
  public async prepare(options: LanguageModelV4CallOptions, signal?: AbortSignal): Promise<void> {
    let hasVideo = false
    for (const message of options.prompt) {
      if (message.role !== 'user') {
        continue
      }
      for (const part of message.content) {
        if (part.type !== 'file' || !part.mediaType.startsWith('video/')) {
          continue
        }

        await this.preparePart(part, signal)
        hasVideo = true
      }
    }
    if (hasVideo) {
      // Hosted video cannot share a Responses request with local functions.
      // The agent resumes with its full catalog after the private inspection.
      options.toolChoice = { type: 'auto' }
      options.tools = [
        { type: 'provider', id: 'openai.video_read', name: OPENAI_VIDEO.name, args: { execution: 'server' } }
      ]
    }
  }

  /**
   * Replace the request-local video part with its Files API reference.
   */
  private async preparePart(part: LanguageModelV4FilePart, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const sessionId = getActiveConversationSessionId()
    const source = part.data.type === 'data'
      ? createHash('sha256').update(part.data.data).digest('hex')
      : part.data.type === 'reference' && part.data.reference['leon']
    const key = JSON.stringify([getActiveProfileName(), sessionId, part.mediaType, source])
    const now = Date.now()

    for (const [id, entry] of this.uploads) {
      if (entry.expiresAt <= now + EXPIRY_MARGIN_MS) {
        this.uploads.delete(id)
      }
    }

    let entry = this.uploads.get(key)
    if (!entry) {
      const extension = OWNER_ATTACHMENT_FORMATS.find((format) => format.mediaType === part.mediaType)?.extensions[0]
      const files = this.files ??= createOpenAI({ apiKey: this.apiKey, baseURL: this.baseURL }).files()
      const result = videoData(part, sessionId).then((data) => files.uploadFile({
        data,
        mediaType: part.mediaType,
        filename: `video${extension ?? ''}`,
        providerOptions: { openai: { purpose: 'user_data', expiresAfter: FILE_TTL_SECONDS } },
        ...(signal ? { abortSignal: signal } : {})
      }))

      entry = { result, expiresAt: now + FILE_TTL_SECONDS * 1_000 }
      this.uploads.set(key, entry)
    }

    try {
      const uploaded = await entry.result
      entry.expiresAt = uploaded.expiresAt?.getTime() ?? entry.expiresAt
      part.data = { type: 'reference', reference: uploaded.providerReference }
    } catch (error) {
      this.uploads.delete(key)
      throw error
    }
  }

  /**
   * Retire files with their provider. The Files API expiry also covers
   * shutdowns and interrupted uploads whose IDs Leon never received.
   */
  public close(): void {
    for (const { result } of this.uploads.values()) {
      void result.then(({ providerReference }) => this.files?.deleteFile?.({
        file: providerReference,
        abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS)
      })).catch(() => {
        // The remote expiry remains in effect if deletion is unavailable.
      })
    }
    this.uploads.clear()
  }
}
