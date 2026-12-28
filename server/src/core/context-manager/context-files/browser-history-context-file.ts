import { hash } from 'node:crypto'
import fs from 'node:fs'
import { isIP } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import SQLite from 'better-sqlite3'

import { DateHelper } from '@/helpers/date-helper'
import { SystemHelper } from '@/helpers/system-helper'
import { ContextFile } from '@/core/context-manager/context-file'
import { ContextStateStore } from '@/core/context-manager/context-state-store'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'

const MAX_DATABASES_TO_QUERY = 6
const MAX_OUTPUT_ENTRIES = 64
const MAX_TOPICS = 3
const MAX_TITLE_LENGTH = 160
const DATABASE_TIMEOUT_MS = 100
const TOPIC_WORD = /^\p{L}{2,20}$/u
const HISTORY_DAYS = 7
const DAY_MS = 86_400_000
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' })
const HISTORY_QUERIES = {
  chromium: 'SELECT url, title, last_visit_time / 1000000.0 - 11644473600 AS ts FROM urls WHERE last_visit_time > 0 ORDER BY last_visit_time DESC',
  firefox: 'SELECT url, title, last_visit_date / 1000000.0 AS ts FROM moz_places WHERE last_visit_date IS NOT NULL ORDER BY last_visit_date DESC',
  safari: 'SELECT hi.url, hv.title, 978307200 + hv.visit_time AS ts FROM history_visits hv JOIN history_items hi ON hi.id = hv.history_item ORDER BY hv.visit_time DESC'
}

interface BrowserHistoryDatabase {
  browser: string
  flavor: keyof typeof HISTORY_QUERIES
  filePath: string
}

interface Visit {
  url: URL
  title: string
  time: number
  day: string
}

interface Snapshot {
  sources: string
  content: string
  denied: string[]
}

// A browser can append visits without modifying its main SQLite file.
function stamp(file: string): string {
  const stats = fs.statSync(file, { throwIfNoEntry: false })
  return stats ? [stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':') : ''
}

/**
 * Count each phrase once per visit. A repeated visit on another day is
 * stronger evidence than a cluster of page loads in the same session.
 */
function summarize(visits: Visit[]): string {
  if (!visits.length) {
    return 'No recent browsing activity available.'
  }

  const signals = new Map<string, { visits: number, days: Set<string> }>()
  for (const visit of visits) {
    const labels = new Set([visit.url.hostname])
    let previous = ''
    for (const part of WORDS.segment(visit.title)) {
      if (part.segment.trim() === '') {
        continue
      }
      // Exclude numbers, identifiers and punctuation from quoted topics.
      const word = part.isWordLike && TOPIC_WORD.test(part.segment)
        ? part.segment.toLowerCase() : ''
      if (word && previous) {
        labels.add(`${previous} ${word}`)
      }
      previous = word
    }
    for (const label of labels) {
      const signal = signals.get(label) ?? { visits: 0, days: new Set<string>() }
      signal.visits++
      signal.days.add(visit.day)
      signals.set(label, signal)
    }
  }

  const topics = [...signals].filter(([, signal]) => signal.visits > 1)
    .sort(([, a], [, b]) => b.days.size - a.days.size || b.visits - a.visits)
    .slice(0, MAX_TOPICS)
    .map(([label, signal]) => signal.days.size > 1
      ? `“${label}” on ${signal.days.size} days` : `“${label}” on ${signal.visits} visits`)

  return topics.length
    ? `Browsing over ${HISTORY_DAYS} days, last active ${visits[0]!.day}: ${topics.join(', ')}.`
    : 'Recent browsing showed no repeated topics.'
}

/**
 * Summarize recent activity in the most recently used readable browser profile.
 */
export class BrowserHistoryContextFile extends ContextFile {
  public readonly filename = 'BROWSER_HISTORY.md'
  private readonly snapshot = new ContextStateStore<Snapshot>(
    '.browser-history-state.json', { sources: '', content: '', denied: [] }
  )

  public constructor(public readonly ttlMs: number) {
    super()
  }

  /**
   * Reuse a verified profile snapshot without caching a second copy of history.
   */
  public generate(): string {
    const sources: Array<{ database: BrowserHistoryDatabase, id: string, version: string }> = []
    for (const database of this.getBrowserHistoryDatabases()) {
      try {
        const main = stamp(database.filePath)
        if (main) {
          const id = hash('sha256', database.filePath)
          sources.push({ database, id, version: main + '/' + stamp(database.filePath + '-wal') })
          if (sources.length === MAX_DATABASES_TO_QUERY) {
            break
          }
        }
      } catch {
        // A protected profile must not prevent sampling other browsers.
      }
    }

    const today = DateHelper.getDateTime().split('T')[0]!
    const key = hash('sha256', JSON.stringify([
      'full-url', today, DateHelper.getTimeZone(), sources.map(({ id, version }) => [id, version])
    ]))
    const previous = this.snapshot.load()
    if (previous?.sources === key) {
      try {
        const content = fs.readFileSync(path.join(getProfilePaths().context, this.filename), 'utf8').trimEnd()
        if (hash('sha256', content) === previous.content) {
          return content
        }
      } catch {
        // A missing snapshot must be regenerated after the profile is re-enabled.
      }
    }

    let visits: Visit[] = []
    let selected: BrowserHistoryDatabase | undefined
    const denied: string[] = []
    let retry = false
    for (const { database, id } of sources) {
      // Leave protected databases alone while unrelated profiles are changing.
      const denial = hash('sha256', today + id)
      if (previous?.denied?.includes(denial)) {
        denied.push(denial)
        continue
      }
      try {
        const entries = this.readVisits(database)
        if (entries.length && (!visits.length || entries[0]!.time > visits[0]!.time)) {
          visits = entries
          selected = database
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'SQLITE_CANTOPEN') {
          denied.push(denial)
        } else {
          retry = true
        }
      }
    }

    const content = [
      `> ${summarize(visits)}`,
      '# BROWSER_HISTORY',
      `- Browser: ${selected?.browser ?? 'unavailable'}`,
      '- Visits may suggest a topic. They do not establish intent.',
      ...visits.map((visit, index) =>
        `- ${index + 1}. ${DateHelper.getDateTime(visit.time)} | ${visit.url.href}`)
    ].join('\n')
    this.snapshot.save({ sources: retry ? '' : key, content: hash('sha256', content), denied })
    return content
  }

  private readVisits(database: BrowserHistoryDatabase): Visit[] {
    try {
      return this.queryVisits(database)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'SQLITE_BUSY') {
        throw error
      }
    }

    // Chromium can keep an exclusive lock while open. Read a private snapshot
    // only for lock contention and discard it if a write raced the copy.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-browser-history-'))
    const copy = path.join(directory, 'history.sqlite')
    const files = ['', '-wal', '-journal']
    try {
      const versions = files.map((suffix) => stamp(database.filePath + suffix))

      for (const [index, suffix] of files.entries()) {
        if (versions[index]) {
          fs.copyFileSync(database.filePath + suffix, copy + suffix, fs.constants.COPYFILE_FICLONE)
        }
      }
      if (files.some((suffix, index) => stamp(database.filePath + suffix) !== versions[index])) {
        throw new Error('Browser history changed during sampling.')
      }
      return this.queryVisits({ ...database, filePath: copy })
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }

  private queryVisits(database: BrowserHistoryDatabase): Visit[] {
    const db = new SQLite(database.filePath, {
      readonly: true, fileMustExist: true, timeout: DATABASE_TIMEOUT_MS
    })

    try {
      const rows = db.prepare(HISTORY_QUERIES[database.flavor] + ' LIMIT ?').all(MAX_OUTPUT_ENTRIES)
      const visits: Visit[] = []
      const now = Date.now()

      for (const row of rows) {
        if (typeof row['ts'] !== 'number' || typeof row['url'] !== 'string') {
          continue
        }

        const time = Math.floor(row['ts'] * 1_000)
        const url = URL.parse(row['url'])
        if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') ||
          url.username || url.password || !url.hostname.includes('.') || isIP(url.hostname) ||
          !Number.isFinite(time) || time > now || now - time >= HISTORY_DAYS * DAY_MS) {
          continue
        }
        visits.push({
          time, day: DateHelper.getDateTime(time).split('T')[0]!,
          url,
          title: typeof row['title'] === 'string' ? row['title'].slice(0, MAX_TITLE_LENGTH) : ''
        })
      }
      return visits
    } finally {
      db.close()
    }
  }

  private getBrowserHistoryDatabases(): BrowserHistoryDatabase[] {
    return [
      ...this.getChromiumHistoryDatabases(),
      ...this.getFirefoxHistoryDatabases(),
      ...this.getSafariHistoryDatabases()
    ]
  }

  private getChromiumHistoryDatabases(): BrowserHistoryDatabase[] {
    const homeDirectory = os.homedir()
    const localAppData =
      process.env['LOCALAPPDATA'] || path.join(homeDirectory, 'AppData', 'Local')

    const browserUserDataRoots = SystemHelper.isWindows()
      ? [
          {
            browser: 'Google Chrome',
            userDataPath: path.join(localAppData, 'Google', 'Chrome', 'User Data')
          },
          {
            browser: 'Microsoft Edge',
            userDataPath: path.join(localAppData, 'Microsoft', 'Edge', 'User Data')
          },
          {
            browser: 'Brave',
            userDataPath: path.join(
              localAppData,
              'BraveSoftware',
              'Brave-Browser',
              'User Data'
            )
          }
        ]
      : SystemHelper.isMacOS()
        ? [
            {
              browser: 'Google Chrome',
              userDataPath: path.join(
                homeDirectory,
                'Library',
                'Application Support',
                'Google',
                'Chrome'
              )
            },
            {
              browser: 'Microsoft Edge',
              userDataPath: path.join(
                homeDirectory,
                'Library',
                'Application Support',
                'Microsoft Edge'
              )
            },
            {
              browser: 'Brave',
              userDataPath: path.join(
                homeDirectory,
                'Library',
                'Application Support',
                'BraveSoftware',
                'Brave-Browser'
              )
            },
            {
              browser: 'Chromium',
              userDataPath: path.join(
                homeDirectory,
                'Library',
                'Application Support',
                'Chromium'
              )
            }
          ]
        : [
            {
              browser: 'Google Chrome',
              userDataPath: path.join(homeDirectory, '.config', 'google-chrome')
            },
            {
              browser: 'Microsoft Edge',
              userDataPath: path.join(homeDirectory, '.config', 'microsoft-edge')
            },
            {
              browser: 'Brave',
              userDataPath: path.join(
                homeDirectory,
                '.config',
                'BraveSoftware',
                'Brave-Browser'
              )
            },
            {
              browser: 'Chromium',
              userDataPath: path.join(homeDirectory, '.config', 'chromium')
            }
          ]

    const databases: BrowserHistoryDatabase[] = []

    for (const root of browserUserDataRoots) {
      if (!fs.existsSync(root.userDataPath)) {
        continue
      }

      let profileDirectories: string[] = []

      try {
        profileDirectories = fs
          .readdirSync(root.userDataPath, { withFileTypes: true })
          .filter((entry) => {
            if (!entry.isDirectory()) {
              return false
            }

            return (
              entry.name === 'Default' ||
              entry.name.startsWith('Profile ')
            )
          })
          .map((entry) => entry.name)
      } catch {
        continue
      }

      for (const profileDirectory of profileDirectories) {
        const historyPath = path.join(root.userDataPath, profileDirectory, 'History')
        databases.push({
          browser: root.browser,
          flavor: 'chromium',
          filePath: historyPath
        })
      }
    }

    return databases
  }

  private getFirefoxHistoryDatabases(): BrowserHistoryDatabase[] {
    const homeDirectory = os.homedir()
    const appData =
      process.env['APPDATA'] || path.join(homeDirectory, 'AppData', 'Roaming')

    const profileRoots = SystemHelper.isWindows()
      ? [path.join(appData, 'Mozilla', 'Firefox', 'Profiles')]
      : SystemHelper.isMacOS()
        ? [
            path.join(
              homeDirectory,
              'Library',
              'Application Support',
              'Firefox',
              'Profiles'
            )
          ]
        : [path.join(homeDirectory, '.mozilla', 'firefox')]

    const databases: BrowserHistoryDatabase[] = []

    for (const profileRoot of profileRoots) {
      if (!fs.existsSync(profileRoot)) {
        continue
      }

      let profileDirectories: string[] = []
      try {
        profileDirectories = fs
          .readdirSync(profileRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        continue
      }

      for (const profileDirectory of profileDirectories) {
        const historyPath = path.join(profileRoot, profileDirectory, 'places.sqlite')
        databases.push({
          browser: 'Firefox',
          flavor: 'firefox',
          filePath: historyPath
        })
      }
    }

    return databases
  }

  private getSafariHistoryDatabases(): BrowserHistoryDatabase[] {
    if (!SystemHelper.isMacOS()) {
      return []
    }

    const homeDirectory = os.homedir()
    const historyPath = path.join(homeDirectory, 'Library', 'Safari', 'History.db')

    return [
      {
        browser: 'Safari',
        flavor: 'safari',
        filePath: historyPath
      }
    ]
  }
}
