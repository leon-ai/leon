import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'

import type { DownloadFileOptions } from '@/helpers/network-helper'

const execFileAsync = promisify(execFile)
const DEFAULT_FILE_ICON_NAME = 'file-line'
const FOLDER_ICON_NAME = 'folder-3-line'
const ZIP_ARCHIVE_EXTENSIONS = new Set(['.zip', '.whl'])
const IMAGE_FILE_EXTENSIONS = [
  '.avif',
  '.bmp',
  '.gif',
  '.heic',
  '.heif',
  '.ico',
  '.jpeg',
  '.jpg',
  '.png',
  '.svg',
  '.tif',
  '.tiff',
  '.webp'
]
const VIDEO_FILE_EXTENSIONS = [
  '.avi',
  '.flv',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp4',
  '.mpeg',
  '.mpg',
  '.ogv',
  '.webm',
  '.wmv'
]
const AUDIO_FILE_EXTENSIONS = [
  '.aac',
  '.aiff',
  '.alac',
  '.flac',
  '.m4a',
  '.mp3',
  '.ogg',
  '.opus',
  '.wav',
  '.wma'
]
const CODE_FILE_EXTENSIONS = [
  '.c',
  '.cc',
  '.clj',
  '.cpp',
  '.cs',
  '.css',
  '.dart',
  '.ex',
  '.exs',
  '.go',
  '.h',
  '.hpp',
  '.html',
  '.java',
  '.js',
  '.jsx',
  '.kt',
  '.lua',
  '.mjs',
  '.php',
  '.pl',
  '.ps1',
  '.py',
  '.rb',
  '.rs',
  '.sass',
  '.scss',
  '.sh',
  '.sql',
  '.swift',
  '.ts',
  '.tsx',
  '.vue',
  '.xml',
  '.yaml',
  '.yml',
  '.zig'
]
const TEXT_FILE_EXTENSIONS = ['.csv', '.log', '.rtf', '.txt']
const ARCHIVE_FILE_EXTENSIONS = [
  '.7z',
  '.bz2',
  '.gz',
  '.rar',
  '.tar',
  '.tgz',
  '.xz',
  '.zip'
]
function mapExtensionsToIcon(
  extensions: string[],
  iconName: string
): Array<[string, string]> {
  return extensions.map((extension) => [extension, iconName])
}

const FILE_EXTENSION_REMIX_ICON_NAMES = new Map<string, string>([
  ...mapExtensionsToIcon(IMAGE_FILE_EXTENSIONS, 'file-image-line'),
  ...mapExtensionsToIcon(VIDEO_FILE_EXTENSIONS, 'file-video-line'),
  ...mapExtensionsToIcon(AUDIO_FILE_EXTENSIONS, 'file-music-line'),
  ...mapExtensionsToIcon(CODE_FILE_EXTENSIONS, 'file-code-line'),
  ...mapExtensionsToIcon(TEXT_FILE_EXTENSIONS, 'file-text-line'),
  ...mapExtensionsToIcon(ARCHIVE_FILE_EXTENSIONS, 'file-zip-line'),
  ['.doc', 'file-word-line'],
  ['.docx', 'file-word-line'],
  ['.md', 'markdown-line'],
  ['.mdx', 'markdown-line'],
  ['.odp', 'file-ppt-line'],
  ['.ods', 'file-excel-line'],
  ['.odt', 'file-word-line'],
  ['.pdf', 'file-pdf-2-line'],
  ['.ppt', 'file-ppt-line'],
  ['.pptx', 'file-ppt-line'],
  ['.xls', 'file-excel-line'],
  ['.xlsx', 'file-excel-line']
])

export class FileHelper {
  /**
   * Publishes synchronous runtime checkpoints without exposing partial JSON.
   */
  public static writeAtomicJSONSync(filename: string, value: unknown): void {
    const temporary = `${filename}.${randomUUID()}.tmp`
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })

    try {
      fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
        flag: 'wx', mode: 0o600
      })
      fs.renameSync(temporary, filename)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }

  /**
   * Publishes complete profile state atomically, optionally without replacing a
   * file created concurrently. Partial writes never become visible to readers.
   */
  public static async writeAtomicJSON(
    filename: string,
    value: unknown,
    options: { exclusive?: boolean } = {}
  ): Promise<void> {
    const temporary = `${filename}.${randomUUID()}.tmp`
    await fs.promises.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
    try {
      await fs.promises.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      if (options.exclusive) {
        await fs.promises.link(temporary, filename)
      } else {
        await fs.promises.rename(temporary, filename)
      }
    } finally {
      await fs.promises.unlink(temporary).catch(() => undefined)
    }
  }

  /**
   * Page UTF-8 text with JavaScript character offsets without loading the file.
   */
  public static async readTextFilePage(
    filename: string,
    offsetChars: number,
    maxChars: number
  ): Promise<{
    content: string
    totalChars: number
    offsetChars: number
    nextOffsetChars: number | null
    truncated: boolean
  }> {
    if (
      !Number.isSafeInteger(offsetChars) ||
      offsetChars < 0 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1
    ) {
      throw new Error('Text paging requires a nonnegative offset and a positive page size.')
    }

    let totalChars = 0
    let content = ''

    for await (const chunk of fs.createReadStream(filename, { encoding: 'utf8' })) {
      const text = String(chunk)
      const start = Math.max(0, offsetChars - totalChars)
      const end = Math.min(text.length, offsetChars + maxChars - totalChars)

      if (start < end) {
        content += text.slice(start, end)
      }

      totalChars += text.length
    }

    const end = Math.min(totalChars, offsetChars + maxChars)

    return {
      content,
      totalChars,
      offsetChars,
      nextOffsetChars: end < totalChars ? end : null,
      truncated: end < totalChars
    }
  }

  public static readonly DEFAULT_FILE_REMIX_ICON_NAME = DEFAULT_FILE_ICON_NAME

  public static readonly FOLDER_REMIX_ICON_NAME = FOLDER_ICON_NAME

  /**
   * Check whether a path exists on disk.
   * @param filePath The path to inspect
   * @returns Whether the path currently exists
   */
  public static isExistingPath(filePath: string): boolean {
    return fs.existsSync(filePath)
  }

  /**
   * Expand a path that starts with the current user's home alias.
   * @param inputPath The path to expand
   * @returns The expanded path
   */
  public static expandHomeAlias(inputPath: string): string {
    if (inputPath === '~') {
      return os.homedir()
    }

    if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
      return path.join(os.homedir(), inputPath.slice(2))
    }

    return inputPath
  }

  /**
   * Open a file or directory with the default operating system application.
   * @param targetPath The file or directory path to open
   * @returns The resolved path that was opened
   */
  public static async openPath(targetPath: string): Promise<string> {
    const { SystemHelper } = await import('@/helpers/system-helper')
    const expandedPath = FileHelper.expandHomeAlias(targetPath)
    const resolvedPath = path.resolve(expandedPath)

    if (!fs.existsSync(resolvedPath)) {
      throw new Error('Path does not exist')
    }

    const targetStats = await fs.promises.stat(resolvedPath)

    if (!targetStats.isDirectory() && !targetStats.isFile()) {
      throw new Error('Unsupported path type')
    }

    await new Promise<void>((resolve, reject) => {
      if (SystemHelper.isWindows()) {
        execFile('cmd.exe', ['/c', 'start', '', resolvedPath], (error) => {
          if (error) {
            reject(error)
            return
          }

          resolve()
        })
        return
      }

      if (SystemHelper.isMacOS()) {
        execFile('open', [resolvedPath], (error) => {
          if (error) {
            reject(error)
            return
          }

          resolve()
        })
        return
      }

      if (SystemHelper.isLinux()) {
        execFile('xdg-open', [resolvedPath], (error) => {
          if (error) {
            reject(error)
            return
          }

          resolve()
        })
        return
      }

      reject(new Error('Unsupported operating system'))
    })

    return resolvedPath
  }

  /**
   * Resolve the Remix icon name for a file path based on its extension.
   * @param filePath The file path or file name to inspect
   * @returns The Remix icon name with its "-line" suffix
   */
  public static getRemixIconName(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase()

    return (
      FILE_EXTENSION_REMIX_ICON_NAMES.get(extension) ||
      DEFAULT_FILE_ICON_NAME
    )
  }

  /**
   * Compatibility wrapper around the network helper so current callers do not
   * need to change while download logic stays centralized.
   * @param fileURL The remote URL or local file path to download from
   * @param destinationPath The destination file path
   * @param options Download behavior options
   */
  public static async downloadFile(
    fileURL: string,
    destinationPath: string,
    options?: DownloadFileOptions
  ): Promise<void> {
    const { NetworkHelper } = await import('@/helpers/network-helper')
    await NetworkHelper.downloadFile(fileURL, destinationPath, options)
  }

  /**
   * Create a manifest file
   * @param manifestPath The manifest file path
   * @param manifestName The manifest name
   * @param manifestVersion The manifest version
   * @param extraData Extra data to add to the manifest
   */
  public static async createManifestFile(
    manifestPath: string,
    manifestName: string,
    manifestVersion: string,
    extraData?: Record<string, unknown>
  ): Promise<void> {
    const manifest = {
      name: manifestName,
      version: manifestVersion,
      setupDate: Date.now(),
      ...extraData
    }

    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2))
  }

  /**
   * Extract archive file using native system commands
   * Supports .zip, .tar, .tar.gz, .tar.xz, .tgz formats across all platforms
   * @param archivePath The path to the archive file
   * @param targetPath The path to extract to
   * @param options Extraction options
   * @example extractArchive('archive.zip', 'output/dir')
   * @example extractArchive('archive.tar.xz', 'output/dir', { stripComponents: 1 })
   */
  public static async extractArchive(
    archivePath: string,
    targetPath: string,
    options?: {
      stripComponents?: number
    }
  ): Promise<void> {
    const { SystemHelper } = await import('@/helpers/system-helper')
    const stripComponents = options?.stripComponents ?? 0

    await fs.promises.mkdir(targetPath, { recursive: true })

    const ext = path.extname(archivePath).toLowerCase()
    const basename = path.basename(archivePath).toLowerCase()

    try {
      if (ZIP_ARCHIVE_EXTENSIONS.has(ext)) {
        if (SystemHelper.isWindows()) {
          await execFileAsync('tar', ['-xf', archivePath, '-C', targetPath], {
            windowsHide: true
          })
        } else {
          await execFileAsync('unzip', ['-o', '-q', archivePath, '-d', targetPath], {
            windowsHide: true
          })
        }
      } else if (
        basename.endsWith('.tar.gz') ||
        basename.endsWith('.tar.xz') ||
        basename.endsWith('.tgz') ||
        ext === '.tar'
      ) {
        const tarArgs = ['-xf', archivePath, '-C', targetPath]

        if (stripComponents > 0) {
          tarArgs.push(`--strip-components=${stripComponents}`)
        }

        execFileSync('tar', tarArgs, {
          stdio: 'inherit',
          windowsHide: true
        })
      } else {
        throw new Error(`Unsupported archive format: ${archivePath}`)
      }
    } catch (error) {
      throw new Error(
        `Failed to extract archive "${archivePath}": ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  /**
   * Dynamically imports a module or JSON file using a file path,
   * ensuring cross-platform compatibility for native ESM imports
   * @param filePath
   * @param options
   * @example dynamicImportFromFile('path/to/module.js')
   */
  public static async dynamicImportFromFile(
    filePath: string,
    options?: ImportCallOptions
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    const absolutePath = path.resolve(filePath)
    const fileURL = url.pathToFileURL(absolutePath).href

    const importer = new Function(
      'url',
      'options',
      'return import(url, options)'
    )

    return importer(fileURL, options)
  }
}
