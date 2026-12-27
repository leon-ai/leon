import fs from 'node:fs/promises'
import path from 'node:path'

const CATALOG_URL = new URL('../../server/src/core/llm-manager/fellows/fellows.json', import.meta.url)
const REPORT_PATH = 'fellows-discovery-report.json'
const REQUEST_TIMEOUT_MS = 20_000
const REQUEST_ATTEMPTS = 2
const HISTORY_FIELDS = ['messageHistory', 'sessions', 'sessionDirectoryEnv', 'sessionDirectorySetting']
const responses = new Map()

/**
 * Read public upstream evidence without executing any code from a fellow.
 */
async function readUpstream(url, { allowMissing = false } = {}) {
  if (!responses.has(url)) {
    responses.set(url, (async () => {
      let lastError

      for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt += 1) {
        try {
          const headers = { 'user-agent': 'Leon-fellows-discovery' }

          if (url.startsWith('https://api.github.com/') && process.env.GITHUB_TOKEN) {
            headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
          }

          const response = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          })

          if (response.status === 404 && allowMissing) {
            return null
          }
          if (!response.ok) {
            const error = new Error(`HTTP ${response.status} ${response.statusText} for ${url}`)
            error.status = response.status
            throw error
          }

          return await response.text()
        } catch (error) {
          // Retry transient failures while preserving the final reason for review.
          lastError = error
        }
      }

      throw lastError
    })())
  }

  return responses.get(url)
}

/**
 * Keep the same release commit when the raw file service is temporarily unavailable.
 */
async function readSource(url, repository, revision, file) {
  try {
    return await readUpstream(url)
  } catch (error) {
    if (!error.status || error.status < 500) {
      throw error
    }
    const api = `https://api.github.com/repos/${repository}/contents/${file}?ref=${revision}`
    const response = JSON.parse(await readUpstream(api))
    if (response.encoding !== 'base64') {
      throw error
    }
    return Buffer.from(response.content, 'base64').toString('utf8')
  }
}

/**
 * Inspect published behavior rather than unreleased development changes.
 * Repositories without published releases use their default branch.
 */
async function getUpstreamRevision(upstream) {
  const repositoryURL = `https://api.github.com/repos/${upstream}`
  const release = await readUpstream(`${repositoryURL}/releases/latest`, { allowMissing: true })
  const reference = release === null
    ? JSON.parse(await readUpstream(repositoryURL)).default_branch
    : JSON.parse(release).tag_name
  const commit = JSON.parse(await readUpstream(`${repositoryURL}/commits/${encodeURIComponent(reference)}`))

  return { reference, revision: commit.sha }
}

function needsReview(check) {
  return check.status === 'unavailable' || check.status === 'changed-or-unverified'
}

/**
 * Compare Leon's storage expectations with public upstream evidence.
 * Missing evidence prompts review; it cannot prove runtime incompatibility.
 */
async function checkFellow(fellow) {
  // Catalog mistakes must fail the checker rather than become upstream warnings.
  if (!fellow.checks.length) {
    throw new Error(`${fellow.label}: no upstream checks are configured.`)
  }

  const storage = [
    ...HISTORY_FIELDS.filter((key) => fellow[key]),
    ...(fellow.personalNotes ?? []).map((_, index) => 'personalNotes.' + index)
  ]
  for (const field of storage) {
    if (!fellow.checks.some((check) => check.field === field && !check.value)) {
      throw new Error(`${fellow.label}: missing storage check for ${field}.`)
    }
  }

  const definitions = fellow.checks.map((check) => {
    const field = check.field || check.value
    let value = check.value ?? field.split('.').reduce((current, key) => current?.[key], fellow)
    const documentation = check.source === undefined
    const sourcePath = documentation ? check.documentation ?? fellow.documentation : fellow.sources[check.source]

    if (check.unverified && fellow.unverified && value) {
      return { field, expected: [value], unverified: true }
    }
    if (typeof value !== 'string' || !value || typeof sourcePath !== 'string' || !sourcePath) {
      throw new Error(`${fellow.label}: invalid upstream check for ${field}.`)
    }

    if (check.basename) {
      value = path.posix.basename(value)
    } else if (check.dirname) {
      value = path.posix.dirname(value)
    }

    // A catalog glob describes variable project names and dates. Check its
    // fixed components alongside the upstream reader's format markers.
    const parts = value.includes('*') ? value.split(/[*/]+/).filter(Boolean) : [value]
    const expected = parts.map((part) => (check.template || '{value}').replace('{value}', part))
    expected.push(...(check.markers ?? []))
    return { field, expected, sourcePath, documentation }
  })
  const checks = []
  let reference = ''
  let revision = ''

  try {
    ({ reference, revision } = await getUpstreamRevision(fellow.upstream))
  } catch (error) {
    checks.push({ field: 'repository', status: 'unavailable', error: error.message })
  }

  for (const check of definitions) {
    const { field, expected, sourcePath, documentation } = check
    if (check.unverified) {
      checks.push({ field, expected, status: 'undocumented' })
      continue
    }
    if (!documentation && !revision) {
      continue
    }
    const source = documentation ? sourcePath
      : `https://raw.githubusercontent.com/${fellow.upstream}/${revision}/${sourcePath}`
    const details = { field, expected, source }

    try {
      const content = documentation ? await readUpstream(source)
        : await readSource(source, fellow.upstream, revision, sourcePath)
      const missing = expected.filter((marker) => !content.includes(marker))
      checks.push({
        ...details, missing,
        status: missing.length ? 'changed-or-unverified' : 'verified'
      })
    } catch (error) {
      checks.push({ ...details, status: 'unavailable', error: error.message })
    }
  }

  return {
    fellow: fellow.label,
    repository: fellow.upstream,
    reference,
    revision,
    status: checks.some(needsReview)
      ? 'needs-review' : checks.some((check) => check.status === 'undocumented') ? 'partial' : 'verified',
    checks,
    ...(fellow.unverified ? { limitation: fellow.unverified } : {})
  }
}

const catalog = JSON.parse(await fs.readFile(CATALOG_URL, 'utf8'))
const report = await Promise.all(catalog.map(checkFellow))

await fs.writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n')

const summary = [
  '## Fellow discovery upstream checks',
  '',
  'These checks are advisory. Text matches confirm public evidence, not runtime compatibility.',
  'Source checks use the latest release or default branch. Documentation checks use the current public pages.',
  '',
  '| Fellow | Result | Upstream reference | Upstream revision |',
  '| --- | --- | --- | --- |',
  ...report.map((entry) =>
    `| ${entry.fellow} | ${entry.status} | ${entry.reference} | ${entry.revision.slice(0, 12)} |`
  ),
  '',
  ...report.flatMap((entry) => entry.checks
    .filter(needsReview)
    .map((check) =>
      `- ${entry.fellow}: ${check.field} (${check.status}). ${check.error ||
        `Expected \`${check.missing.join(', ')}\` in [upstream source](${check.source}).`}`
    )
  ),
  '',
  '### Known limitations',
  '',
  ...report.filter((entry) => entry.limitation).map((entry) => `- ${entry.fellow}: ${entry.limitation}`)
].join('\n') + '\n'

console.log(summary)

if (process.env.GITHUB_STEP_SUMMARY) {
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary)
}

// Upstream text and availability can change independently of Leon's runtime.
// Keep those signals visible without blocking otherwise working discovery.
for (const entry of report.filter((entry) => entry.status === 'needs-review')) {
  console.warn(`::warning::${entry.fellow}: upstream evidence needs review. See the discovery report.`)
}
