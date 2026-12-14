import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import { Type, type Static, type TArray, type TString } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

import { isMainVersion, requiredUpdateReason } from '../distribution/release-version.js'

import { formatReleaseChanges, isReleaseDate, RELEASE_DATE_COMMENT_PREFIX, RELEASE_DATE_COMMENT_SUFFIX,
  UPDATE_CHANGELOG_SECTIONS, type ReleaseChangeScope } from '../../bridges/runtime/contracts/updates'
import { RELEASE_ASSET_NAME } from '../../bridges/runtime/contracts/update-status.js'

export { RELEASE_ASSET_NAME } from '../../bridges/runtime/contracts/update-status.js'

const semver = createRequire(import.meta.url)('semver') as {
  valid: (value: string) => string | null
  gt: (left: string, right: string) => boolean
  major: (version: string) => number
}
const MAXIMUM_CONTENT_BYTES = 100_000
export const RELEASE_SOURCE_NAME = 'release.json'
const versionString = Type.String({ minLength: 1, maxLength: 128 })
const desktopSchema = Type.Object({ minimumServerVersion: versionString, minimumSupportedVersion: Type.Optional(versionString) }, { additionalProperties: false })
const markdown = Type.String({ minLength: 1, maxLength: 8_000 })
const changes = Object.fromEntries(UPDATE_CHANGELOG_SECTIONS.map(({ id }) => [id,
  Type.Array(markdown, { maxItems: 100 })])) as Record<ReleaseChangeScope, TArray<TString>>
const releaseSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  version: versionString,
  date: Type.String({ minLength: 10, maxLength: 10 }),
  desktop: desktopSchema,
  server: Type.Optional(Type.Object({ minimumSupportedVersion: versionString }, { additionalProperties: false })),
  requiredUpdateReason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  title: Type.String({ minLength: 1, maxLength: 160 }),
  summary: Type.Array(markdown, { minItems: 1 }),
  changes: Type.Object(changes, { additionalProperties: false })
}, { additionalProperties: false })

export type ReleaseContent = Static<typeof releaseSchema>

export interface PublishedDistribution {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: { name: string }[]
}

/**
 * Validates Desktop compatibility independently of release-note readiness so
 * the packaged host can use the same floor during development and distribution.
 */
export function getMinimumServerVersion(desktop: unknown, version: string): string {
  assert(Value.Check(desktopSchema, desktop), 'release.json must specify desktop.minimumServerVersion')
  const { minimumServerVersion } = desktop

  assert(semver.valid(minimumServerVersion) === minimumServerVersion &&
    semver.major(minimumServerVersion) === semver.major(version) && !semver.gt(minimumServerVersion, version),
  'desktop.minimumServerVersion must be a canonical SemVer in the release major, at or below the release version')

  return minimumServerVersion
}

/**
 * Validates the authored payload before it can become a release description or
 * a client asset. Versions are committed in source, never stamped only in CI.
 */
export function validateReleaseContent(value: unknown, version: string, tag: string): ReleaseContent {
  assert(semver.valid(version) === version, 'Release versions must be canonical SemVer without build metadata')
  assert.equal(tag, `v${version}`, 'The release tag must match package.json')
  assert(Value.Check(releaseSchema, value), 'release.json does not match the release content schema')
  assert.equal(value.version, version, 'Release content must match package.json')
  getMinimumServerVersion(value.desktop, version)
  requiredUpdateReason(value, version)
  assert(isReleaseDate(value.date), 'Release date must be a UTC calendar day in YYYY-MM-DD format')
  assert(value.title.trim() && value.summary.every((paragraph) => paragraph.trim()), 'Release title and summary paragraphs must not be blank')
  assert(Buffer.byteLength(JSON.stringify(value)) <= MAXIMUM_CONTENT_BYTES, 'Release content is too large')

  return value
}

/**
 * Generates the public Markdown and app payload from one reviewed document.
 */
export function formatReleaseNotes(content: ReleaseContent, target: 'app' | 'github' = 'app'): string {
  // Installed clients parse the date marker and changelog heading from the app notes.
  const sections = target === 'github'
    ? ['## Summary', ...content.summary, '## Changes']
    : [`${RELEASE_DATE_COMMENT_PREFIX}${content.date}${RELEASE_DATE_COMMENT_SUFFIX}`, ...content.summary, '## Full changelog']
  for (const { id, label } of UPDATE_CHANGELOG_SECTIONS) {
    if (content.changes[id].length) {
      sections.push(`### ${label}\n\n${formatReleaseChanges(content.changes[id])}`)
    }
  }

  return `${sections.join('\n\n')}\n`
}

/**
 * Use the most recent OTA-capable main release across milestone transitions.
 * Published versions cannot be reused, including retries.
 */
export function selectPreviousDistribution(releases: PublishedDistribution[], version: string): PublishedDistribution | null {
  const main = releases.filter((release) => !release.draft && isMainVersion(release.tag_name))
  assert(main.every((release) => semver.gt(version, release.tag_name)), 'The release must advance the main feed')

  return main.filter((release) => release.assets.some(({ name }) => name === RELEASE_ASSET_NAME))
    .sort((left, right) => semver.gt(left.tag_name, right.tag_name) ? -1 : 1)[0] ?? null
}
