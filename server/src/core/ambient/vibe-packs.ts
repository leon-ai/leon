import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { CACHE_PATH } from '@/constants'
import { FileHelper } from '@/helpers/file-helper'
import { NetworkHelper } from '@/helpers/network-helper'

import { DEFAULT_VIBE_VIEW_PATH, VIBE_SCENES_PATH } from './vibe-catalog'

const RELEASE_URL = 'https://github.com/leon-ai/leon-vibes/releases/download/v1.0.0'
const DOWNLOAD_TIMEOUT_MS = 120_000
const RETRY_DELAY_MS = 4_000
const VIBES_DIRECTORY = 'vibes'

const seasonChecksums = {
  [DEFAULT_VIBE_VIEW_PATH]: {
    spring: '85b12382d6c592d20d855594ce948c944f0b071026e705626ae1c6d6fef19c9b',
    summer: 'b6345057d751964acb403d4261e445f267c009fad032b71ddf8d283d483a1ffc',
    autumn: '422175f66f304de3b2f8c7e5d93ca72917f733c5d40a3cc0e6b833072d1a079d',
    winter: '3156c90893e565acb6e3d3e6bf9da3a4646ab6e7cb27b2cc142bd3672aca08b2'
  }
}

export const VIBE_PACKS = Object.entries(seasonChecksums).flatMap(([viewPath, seasons]) => (
  Object.entries(seasons).map(([season, sha256]) => ({
    viewPath,
    season,
    sha256,
    url: `${RELEASE_URL}/${viewPath.replaceAll('/', '.')}.${season}.zip`
  }))
))

type VibePack = (typeof VIBE_PACKS)[number]
type SeasonDownloads = Map<string, Promise<string>>

const viewDownloads = new Map<string, SeasonDownloads>()

/**
 * Uses the default artwork when a profile has no matching view for this season.
 */
export function selectVibePack(viewPath: string | undefined, season: string): VibePack | undefined {
  return VIBE_PACKS.find((pack) => pack.viewPath === viewPath && pack.season === season) ??
    VIBE_PACKS.find((pack) => pack.viewPath === DEFAULT_VIBE_VIEW_PATH && pack.season === season)
}

/**
 * Installs a checksum-pinned season atomically. The digest directory is shared
 * across releases of the same artwork, including concurrent setup and server runs.
 * Supplying a CLI announcement enables terminal progress when a download is needed.
 */
export async function installVibePack(
  pack: VibePack,
  announceDownload?: () => void
): Promise<string> {
  const cache = path.join(CACHE_PATH, VIBES_DIRECTORY)
  const installed = path.join(cache, pack.sha256)

  if (existsSync(installed)) {
    return installed
  }

  await fs.mkdir(cache, { recursive: true })
  const staging = await fs.mkdtemp(path.join(cache, '.install-'))
  const archive = path.join(staging, path.basename(new URL(pack.url).pathname))
  const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)

  try {
    announceDownload?.()
    await NetworkHelper.downloadFile(pack.url, archive, {
      sha256: pack.sha256,
      signal: deadline,
      cliProgress: Boolean(announceDownload)
    })
    await FileHelper.extractArchive(archive, staging)
    const season = path.join(staging, VIBE_SCENES_PATH, pack.viewPath, pack.season)

    try {
      await fs.rename(season, installed)
    } catch (error) {
      // Another process can publish the same verified pack while this download runs.
      if (!existsSync(installed)) {
        throw error
      }
    }

    return installed
  } catch (error) {
    deadline.throwIfAborted()
    throw error
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

/**
 * Starts one sequential download per season for this view across all profiles on the instance.
 * Each image waits only until its own season is available.
 */
export function prepareVibeView(first: VibePack): Promise<string> {
  const key = first.viewPath
  let downloads = viewDownloads.get(key)

  if (!downloads) {
    downloads = new Map()
    viewDownloads.set(key, downloads)
    const others = VIBE_PACKS.filter((pack) => pack.viewPath === first.viewPath && pack !== first)
    let previous = Promise.resolve('')

    for (const pack of [first, ...others]) {
      previous = previous.then(() => installVibePack(pack))
      downloads.set(pack.season, previous)
    }

    // A failed transfer stops background work until a subsequent visit retries.
    void previous.then(() => {
      viewDownloads.delete(key)
    }, async (error: unknown) => {
      const { LogHelper } = await import('@/helpers/log-helper')
      LogHelper.warning(`I could not prepare my vibes artwork: ${String(error)}`)
      setTimeout(() => {
        viewDownloads.delete(key)
      }, RETRY_DELAY_MS).unref()
    })
  }

  // A season already on disk stays available even if another season is offline.
  const installed = path.join(CACHE_PATH, VIBES_DIRECTORY, first.sha256)
  if (existsSync(installed)) {
    return Promise.resolve(installed)
  }

  return downloads.get(first.season)!
}
