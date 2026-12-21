import { Lexer } from 'marked'

import { markdownToText } from '../../helpers/markdown-helper'
import { isReleaseDate, RELEASE_DATE_COMMENT_PREFIX, RELEASE_DATE_COMMENT_SUFFIX,
  UPDATE_CHANGELOG_SECTIONS, type ReleaseChangeScope } from '../../../../bridges/runtime/contracts/updates'

const FULL_CHANGELOG_HEADING = 'full changelog'

/**
 * Preserves authored Markdown while separating owner-facing highlights from
 * categorized details. Older releases may use Improved/Fixed section headings.
 */
export function parseReleaseNotes(markdown: string): {
  date?: string
  highlights: string
  changelog: Record<ReleaseChangeScope, string>
} {
  const changelog: Record<ReleaseChangeScope, string> = { new: '', improvements: '', fixes: '', removed: '' }
  const [firstLine = ''] = markdown.split('\n', 1)
  const marker = firstLine.trimEnd()
  const date = marker.startsWith(RELEASE_DATE_COMMENT_PREFIX) && marker.endsWith(RELEASE_DATE_COMMENT_SUFFIX)
    ? marker.slice(RELEASE_DATE_COMMENT_PREFIX.length, -RELEASE_DATE_COMMENT_SUFFIX.length) : undefined
  // The generated comment carries the authored date without adding visible Markdown.
  const body = date === undefined ? markdown : markdown.slice(firstLine.length).trimStart()
  let highlights = ''
  let scope: ReleaseChangeScope | null = null
  for (const token of Lexer.lex(body)) {
    if (token.type === 'heading') {
      const heading = markdownToText(token.text).trim().toLowerCase()
      if (heading === FULL_CHANGELOG_HEADING) {
        scope = null
        continue
      }
      const category = UPDATE_CHANGELOG_SECTIONS.find((section) => section.headings.some((label) => label === heading))
      if (category) {
        scope = category.id
        continue
      }
    }
    if (scope) {
      changelog[scope] += token.raw
    } else {
      highlights += token.raw
    }
  }

  for (const section of UPDATE_CHANGELOG_SECTIONS) {
    changelog[section.id] = changelog[section.id].trim()
  }

  return { ...(date && isReleaseDate(date) ? { date } : {}), highlights: highlights.trim(), changelog }
}
