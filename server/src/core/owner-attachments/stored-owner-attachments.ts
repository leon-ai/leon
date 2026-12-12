import fs from 'node:fs/promises'

import { OWNER_ATTACHMENT_MAX_BYTES } from '@/constants'
import { readArtifact } from '@/core/artifacts/artifact-store'
import type { Artifact } from '@/core/artifacts/artifact-types'
import { CONFIG_STATE } from '@/core/config-states/config-state'
import { LLM_PROVIDER } from '@/core'
import { getLLMModelCatalogEntry } from '@/core/llm-manager/llm-model-catalog'
import { getInstalledLocalLLMProjector } from '@/core/llm-manager/llm-routing'
import { LLAMACPP_IMAGE_INPUTS } from '@/core/llm-manager/local-model-catalog'
import { LLMProviders, type AgentModelFile } from '@/core/llm-manager/types'
import { withOwnerAttachmentReferences } from './owner-attachments'
import {
  OWNER_ATTACHMENT_SOURCE, OWNER_ATTACHMENT_MAX_COUNT, OPENAI_VIDEO_MAX_BYTES,
  getOwnerAttachmentFormat, getOwnerAttachmentSizeLimit
} from './owner-attachment-contract'

const MAX_ATTACHMENT_BYTES = OWNER_ATTACHMENT_MAX_BYTES

/**
 * Resolves only owner uploads belonging to the authenticated session. The server
 * rechecks stored metadata instead of accepting paths or MIME claims in messages.
 */
export async function resolveOwnerAttachments(sessionId: string, ids: readonly string[]): Promise<Artifact[]> {
  if (ids.length > OWNER_ATTACHMENT_MAX_COUNT || new Set(ids).size !== ids.length) {
    throw new Error(`I can attach up to ${OWNER_ATTACHMENT_MAX_COUNT} distinct files per message.`)
  }
  const attachments: Artifact[] = []
  for (const id of ids) {
    const resolved = await readArtifact(sessionId, id).catch(() => {
      throw new Error('I could not find an attachment in this session. Please attach it again.')
    })
    const { artifact, path: filename } = resolved
    const format = getOwnerAttachmentFormat(artifact.filename, artifact.mime_type)
    const stat = await fs.stat(filename)
    if (artifact.source !== OWNER_ATTACHMENT_SOURCE || !format || !stat.isFile() ||
      stat.size !== artifact.size_bytes || !stat.size || stat.size > getOwnerAttachmentSizeLimit(format)) {
      throw new Error('This attachment is unavailable or exceeds its file limit.')
    }
    attachments.push(artifact)
  }

  return attachments
}

/**
 * Hosted video streams from session storage at provider dispatch. Only
 * attachments included inline consume the aggregate inference byte budget.
 */
export async function prepareStoredOwnerAttachments(query: string, sessionId: string, ids: readonly string[]): Promise<{ query: string, files: AgentModelFile[] }> {
  if (!ids.length) {
    return { query, files: [] }
  }
  const attachments = await resolveOwnerAttachments(sessionId, ids)
  const target = CONFIG_STATE.getModelState().getAgentTarget()
  const checkConnection =
    (target.provider === LLMProviders.LlamaCPP && attachments.some(({ mime_type }) => mime_type.startsWith('image/'))) ||
    (target.provider === LLMProviders.OpenAI && attachments.some(({ mime_type }) => mime_type.startsWith('video/')))
  let supported = checkConnection
    ? (await LLM_PROVIDER.getAgentNativeModelCapabilities()).inputMediaTypes
    : target.provider && getLLMModelCatalogEntry(target.provider, target.model)?.inputMediaTypes
  if (!supported && target.provider === LLMProviders.LlamaCPP &&
      getInstalledLocalLLMProjector(target.model)) {
    // A different profile can hold the shared local server until this turn
    // acquires its slot. The provider checks vision once the target is loaded.
    supported = LLAMACPP_IMAGE_INPUTS
  }
  const files: AgentModelFile[] = []
  const references = []
  let nativeBytes = 0
  for (const artifact of attachments) {
    const { path: filename } = await readArtifact(sessionId, artifact.id)
    const hostedVideo = target.provider === LLMProviders.OpenAI && artifact.mime_type.startsWith('video/')
    const nativeInput = Boolean(supported?.includes(artifact.mime_type) && (hostedVideo
      ? artifact.size_bytes <= OPENAI_VIDEO_MAX_BYTES
      : nativeBytes + artifact.size_bytes <= MAX_ATTACHMENT_BYTES))
    references.push({ name: artifact.filename, path: filename, mediaType: artifact.mime_type, nativeInput })
    if (nativeInput && hostedVideo) {
      files.push({
        filename: artifact.filename,
        mediaType: artifact.mime_type,
        ownerVideoId: artifact.id,
        dataBase64: ''
      })
    } else if (nativeInput) {
      const buffer = await fs.readFile(filename)
      nativeBytes += buffer.length
      files.push({ filename: artifact.filename, mediaType: artifact.mime_type, dataBase64: buffer.toString('base64') })
    }
  }

  return { query: withOwnerAttachmentReferences(query, references), files }
}

