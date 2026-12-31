import type { CuaExecutionContext as ToolExecutionContext,
  ComputerUseImageDimensions,
  ComputerUseImageTransform,
  CuaToolResult,
  PersistedComputerUseImages
} from './types'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { getFfmpegBinaryPath } from './ffmpeg'

import {
  COMPUTER_USE_ARTIFACT_DIRECTORY,
  COMPUTER_USE_MODEL_IMAGE_LIMIT,
  COMPUTER_USE_TEXT_PREVIEW_MAX_CHARS,
  IMAGE_EXTENSION_BY_MIME_TYPE
} from './constants'
import { calculateComputerUseModelImageDimensions } from './computer-use-coordinate-mapper'
import { createComputerUseCoordinateGuide, createComputerUseSetOfMarkPlan } from './computer-use-set-of-mark'
import { ComputerUseSetOfMarkMode } from './types'

const execFileAsync = promisify(execFile)
const VISUAL_STATE_ID_LENGTH = 16
// Exclude window borders and title bars. A small luminance sample is enough
// to distinguish a solid launch surface from rendered content.
const CONTENT_SAMPLE = 'crop=iw*0.9:ih*0.8,scale=64:36:flags=area,format=gray'
const READING_IMAGE_PIXEL_BUDGET = 1_600_000
const READING_IMAGE_SCALE = 2
const READING_CROP_MARGIN_RATIO = 0.1
const COMPACT_PREVIEW_MIN_BYTES = 96 * 1_024
const COMPACT_PREVIEW_JPEG_QUALITY = '3'
const COMPACT_PREVIEW_MEDIA_TYPE = 'image/jpeg'

interface ComputerUseModelImage {
  dataBase64: string
  mediaType: string
  dimensions: ComputerUseImageDimensions
  setOfMark: PersistedComputerUseImages['setOfMark']
}

/**
 * Persists complete evidence while returning only bounded model attachments.
 */
export class ComputerUseArtifactStore {
  /**
   * Check only a pending window capture, without persisting intermediate frames.
   * If a decoder is unavailable, let the agent inspect the original evidence.
   */
  public async hasBlankContent(result: CuaToolResult, signal?: AbortSignal): Promise<boolean> {
    const image = result.images.at(-1)
    if (!image?.dataBase64 || image.mimeType !== 'image/png') {
      return false
    }

    try {
      const binary = await getFfmpegBinaryPath()
      const sample = execFileAsync(binary, [
        '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'png', '-i', 'pipe:0',
        '-vf', CONTENT_SAMPLE, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'
      ], { encoding: 'buffer', signal, timeout: 1_000 })
      // The decoder can close its input early when a capture is invalid.
      sample.child.stdin?.on('error', () => undefined)
      sample.child.stdin?.end(Buffer.from(image.dataBase64, 'base64'))
      const { stdout } = await sample

      return stdout.length > 0 && stdout.every((value) => value === stdout[0])
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }


  /**
   * Preserve the original pixels for reading. Only action previews need guides.
   * This is evidence from the last observation, not a fresh desktop capture.
   */
  public async createCrop(
    input: ToolExecutionContext,
    region: Record<string, unknown>,
    transform: ComputerUseImageTransform,
    guides: boolean
  ): Promise<{
    width: number
    height: number
    source: ComputerUseImageDimensions
    sourceOffset: { x: number, y: number }
    artifacts: PersistedComputerUseImages['artifacts']
    modelFiles: PersistedComputerUseImages['modelFiles']
  }> {
    if (!transform.artifactPath || transform.sourceOffset) {
      throw new Error('Zoom requires an original window or desktop capture and FFmpeg. Observe the target again.')
    }
    let x = Number(region['x1']), y = Number(region['y1'])
    let width = Number(region['x2']) - x, height = Number(region['y2']) - y
    if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 ||
        width <= 0 || height <= 0 || x + width > transform.source.width ||
        y + height > transform.source.height) {
      throw new Error('The zoom region must be inside the observed image.')
    }
    // Preserve nearby line endings when the selected rectangle is too tight.
    // Only expand within the source image; never introduce blank border pixels.
    const marginX = Math.ceil(width * READING_CROP_MARGIN_RATIO)
    const marginY = Math.ceil(height * READING_CROP_MARGIN_RATIO)
    const right = Math.min(transform.source.width, x + width + marginX)
    const bottom = Math.min(transform.source.height, y + height + marginY)
    x = Math.max(0, x - marginX)
    y = Math.max(0, y - marginY)
    width = right - x
    height = bottom - y
    const pixels = width * height
    if (pixels > READING_IMAGE_PIXEL_BUDGET) {
      throw new Error('Select a smaller reading region so the original text detail can be preserved.')
    }
    // Enlarge small text for inspection, but never downsample a reading crop.
    const scale = Math.min(READING_IMAGE_SCALE, Math.sqrt(READING_IMAGE_PIXEL_BUDGET / pixels))
    const outputWidth = Math.floor(width * scale), outputHeight = Math.floor(height * scale)
    const artifactPath = path.join(this.getArtifactDirectory(input), `${Date.now()}-${randomUUID()}-read.png`)
    const binary = await getFfmpegBinaryPath()

    await execFileAsync(binary, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', transform.artifactPath,
      '-vf', `crop=${width}:${height}:${x}:${y}:exact=1,scale=${outputWidth}:${outputHeight}:flags=lanczos`,
      '-frames:v', '1', '-y', artifactPath
    ])
    const image = await fs.promises.readFile(artifactPath)
    const preview = guides ? await this.createModelImage(
      artifactPath, 'png', { content: image, mediaType: 'image/png' },
      { width: outputWidth, height: outputHeight }, null, ComputerUseSetOfMarkMode.Auto, true
    ) : undefined

    return {
      width: preview?.dimensions?.width ?? outputWidth,
      height: preview?.dimensions?.height ?? outputHeight,
      source: { width, height },
      sourceOffset: { x, y },
      artifacts: [{ path: artifactPath, mime_type: 'image/png', size_bytes: image.byteLength }],
      modelFiles: [{ dataBase64: preview?.dataBase64 ?? image.toString('base64'), mediaType: 'image/png', filename: path.basename(artifactPath), visualDetail: 'high' }]
    }
  }

  public async persistCaptureMetadata(
    images: PersistedComputerUseImages,
    observation: Record<string, unknown>
  ): Promise<void> {
    if (!images.transform) return
    const artifact = images.artifacts.at(-1)
    if (typeof artifact?.['path'] !== 'string') return
    // Bind tutorial targets to the exact image, not a later window snapshot.
    const metadataPath = `${artifact['path']}.json`
    const content = JSON.stringify({
      screenshot_width: images.transform.model.width,
      screenshot_height: images.transform.model.height,
      elements: observation['elements'] || []
    })
    await fs.promises.writeFile(metadataPath, content)
    // Metadata is evidence too; Satellite must carry it with the original PNG.
    images.artifacts.push({
      path: metadataPath,
      mime_type: 'application/json',
      size_bytes: Buffer.byteLength(content)
    })
  }

  public getArtifactDirectory(input: ToolExecutionContext): string {
    const sessionDirectory = encodeURIComponent(
      input.conversationSessionId || 'unscoped'
    )
    return path.join(
      getProfilePaths(input.profileName).sessions,
      sessionDirectory,
      'artifacts',
      COMPUTER_USE_ARTIFACT_DIRECTORY
    )
  }

  public async persistStructuredResult(
    input: ToolExecutionContext,
    action: string,
    result: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const artifactDirectory = this.getArtifactDirectory(input)
    await fs.promises.mkdir(artifactDirectory, { recursive: true })
    const artifactPath = path.join(
      artifactDirectory,
      `${Date.now()}-${randomUUID()}-${action}.json`
    )
    const content = `${JSON.stringify(result, null, 2)}\n`
    await fs.promises.writeFile(artifactPath, content, 'utf8')

    return {
      path: artifactPath,
      mime_type: 'application/json',
      size_bytes: Buffer.byteLength(content)
    }
  }

  public async persistImages(
    input: ToolExecutionContext,
    action: string,
    structuredResult: Record<string, unknown> | null,
    result: Pick<CuaToolResult, 'images'>,
    setOfMarkMode = ComputerUseSetOfMarkMode.Auto,
    includeModelImage = true
  ): Promise<PersistedComputerUseImages> {
    if (result.images.length === 0) {
      return {
        artifacts: [],
        modelFiles: [],
        transform: null,
        setOfMark: [],
        visualStateId: null
      }
    }

    const artifactDirectory = this.getArtifactDirectory(input)
    await fs.promises.mkdir(artifactDirectory, { recursive: true })
    const sourceDimensions = includeModelImage ? this.getCaptureDimensions(action, structuredResult) : null

    const persistedImages = await Promise.all(
      result.images.map(async (image, index) => {
        const extension = IMAGE_EXTENSION_BY_MIME_TYPE[image.mimeType] || 'bin'
        const artifactPath = path.join(
          artifactDirectory,
          `${Date.now()}-${randomUUID()}.${extension}`
        )
        const content = Buffer.from(image.dataBase64, 'base64')
        const stateHash = createHash('sha256').update(content)
        // A Wayland popup can change without altering the parent PNG.
        // Keep the retry and focus checks on the same observation identity.
        if (Array.isArray(structuredResult?.['gnome_dropdowns'])) {
          stateHash.update(JSON.stringify(structuredResult['gnome_dropdowns']))
        }
        await fs.promises.writeFile(artifactPath, content)
        const isLatestImage = index === result.images.length - 1
        const modelImage =
          isLatestImage && sourceDimensions
            ? await this.createModelImage(
                artifactPath,
                extension,
                { content, mediaType: image.mimeType },
                sourceDimensions,
                action === 'get_window_state' ? structuredResult : null,
                setOfMarkMode,
                false
              )
            : {
                dataBase64: image.dataBase64,
                mediaType: image.mimeType,
                dimensions: sourceDimensions,
                setOfMark: []
              }

        return {
          artifact: {
            path: artifactPath,
            mime_type: image.mimeType,
            size_bytes: content.byteLength
          },
          modelFile: {
            dataBase64: modelImage.dataBase64,
            mediaType: modelImage.mediaType,
            filename: path.basename(artifactPath, `.${extension}`) +
              `.${IMAGE_EXTENSION_BY_MIME_TYPE[modelImage.mediaType] ?? extension}`,
            visualDetail: 'high' as const
          },
          modelDimensions: modelImage.dimensions,
          setOfMark: modelImage.setOfMark,
          visualStateId: stateHash
            .digest('hex')
            .slice(0, VISUAL_STATE_ID_LENGTH)
        }
      })
    )
    const latestImage = persistedImages.at(-1)
    const transform =
      sourceDimensions && latestImage?.modelDimensions
        ? {
            source: sourceDimensions,
            model: latestImage.modelDimensions,
            artifactPath: latestImage.artifact.path
          }
        : null

    return {
      artifacts: persistedImages.map(({ artifact }) => artifact),
      modelFiles: includeModelImage ? persistedImages
        .slice(-COMPUTER_USE_MODEL_IMAGE_LIMIT)
        .map(({ modelFile }) => modelFile) : [],
      transform,
      setOfMark: latestImage?.setOfMark || [],
      visualStateId: latestImage?.visualStateId || null
    }
  }

  public buildTextPreview(value: string): string {
    if (value.length <= COMPUTER_USE_TEXT_PREVIEW_MAX_CHARS) {
      return value
    }

    return `${value.slice(0, COMPUTER_USE_TEXT_PREVIEW_MAX_CHARS)}\n...[truncated]`
  }

  private getCaptureDimensions(
    action: string,
    result: Record<string, unknown> | null
  ): ComputerUseImageDimensions | null {
    if (action !== 'get_window_state' && action !== 'get_desktop_state') {
      return null
    }

    const width = result?.['screenshot_width']
    const height = result?.['screenshot_height']
    return typeof width === 'number' &&
      Number.isFinite(width) &&
      width > 0 &&
      typeof height === 'number' &&
      Number.isFinite(height) &&
      height > 0
      ? { width, height }
      : null
  }

  private async createModelImage(
    artifactPath: string,
    extension: string,
    original: { content: Buffer, mediaType: string },
    sourceDimensions: ComputerUseImageDimensions,
    structuredResult: Record<string, unknown> | null,
    setOfMarkMode: ComputerUseSetOfMarkMode,
    zoomed: boolean
  ): Promise<ComputerUseModelImage> {
    const modelDimensions = calculateComputerUseModelImageDimensions(
      sourceDimensions
    )
    const setOfMark = createComputerUseSetOfMarkPlan(
      structuredResult,
      setOfMarkMode,
      modelDimensions
    )
    // Zoom is also used when AX exposes no controls. Give the model actual
    // pixel references rather than asking it to estimate an unlabelled crop.
    const coordinateGuide = zoomed ? createComputerUseCoordinateGuide(modelDimensions) : ''
    const needsResize =
      modelDimensions.width !== sourceDimensions.width ||
      modelDimensions.height !== sourceDimensions.height
    // Only model attachments use compact encoding. Original captures retain
    // their pixels and format for owner evidence and precise reading crops.
    const compress = !zoomed && original.mediaType === 'image/png' &&
      original.content.byteLength >= COMPACT_PREVIEW_MIN_BYTES
    const originalImage = (): ComputerUseModelImage => ({
      dataBase64: original.content.toString('base64'),
      mediaType: original.mediaType,
      dimensions: sourceDimensions,
      setOfMark: []
    })
    if (
      extension === 'bin' ||
      (!needsResize && !setOfMark.filter && !coordinateGuide && !compress)
    ) {
      return originalImage()
    }

    const modelImagePath = `${artifactPath}.model.${compress ? 'jpg' : extension}`
    try {
      const filters = [
        ...(needsResize
          ? [`scale=${modelDimensions.width}:${modelDimensions.height}:flags=lanczos`]
          : []),
        ...(setOfMark.filter ? [setOfMark.filter] : []),
        ...(coordinateGuide ? [coordinateGuide] : [])
      ].join(',')
      const binary = await getFfmpegBinaryPath()

      await execFileAsync(binary, [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        artifactPath,
        ...(filters ? ['-vf', filters] : []),
        ...(compress ? ['-q:v', COMPACT_PREVIEW_JPEG_QUALITY, '-pix_fmt', 'yuvj444p'] : []),
        '-frames:v',
        '1',
        '-y',
        modelImagePath
      ])
      const resizedContent = await fs.promises.readFile(modelImagePath)
      if (compress && resizedContent.byteLength >= original.content.byteLength &&
          !needsResize && !setOfMark.filter) {
        return originalImage()
      }
      return {
        dataBase64: resizedContent.toString('base64'),
        mediaType: compress ? COMPACT_PREVIEW_MEDIA_TYPE : original.mediaType,
        dimensions: modelDimensions,
        setOfMark: setOfMark.annotations
      }
    } catch {
      return originalImage()
    } finally {
      await fs.promises.rm(modelImagePath, { force: true })
    }
  }
}
