import Database from 'better-sqlite3'

import { fullTextQuery } from '@/helpers/full-text-search'
import { buildLexicalFallbackQueries, tokenizeQuery } from '../../memory-manager/qmd/qmd-retrieval'

/**
 * Index only approved, redacted excerpts. Store tokens separately from the
 * original text so evidence stays verbatim even after Han word segmentation.
 */
export class FellowIndex {
  private readonly db = new Database(':memory:')

  constructor(private readonly excerpts: string[]) {
    this.db.exec('PRAGMA temp_store = MEMORY')
    this.db.exec('CREATE VIRTUAL TABLE passages USING fts5(tokens, content=\'\')')
    const insert = this.db.prepare('INSERT INTO passages(rowid, tokens) VALUES (?, ?)')

    this.db.transaction(() => {
      for (const [index, text] of excerpts.entries()) {
        insert.run(index + 1, tokenizeQuery(text).join(' '))
      }
    })()
  }

  /**
   * Prefer intact phrases, then allow words between terms. Relax long queries
   * only after a miss so common words cannot bury a specific disclosure.
   */
  public *rank(terms: string[]): Generator<string> {
    const select = this.db.prepare('SELECT rowid FROM passages WHERE passages MATCH ? ORDER BY rank, rowid')
    const queries = terms.map((term) => fullTextQuery(tokenizeQuery(term))).filter(({ match }) => match)
    const seen = new Set<number>()
    const matches = function* (pass: string[]): Generator<number> {
      if (!pass.length) {
        return
      }
      const match = pass.map((query) => '(' + query + ')').join(' OR ')
      for (const row of select.iterate(match)) {
        const id = Number(row['rowid'])
        if (!seen.has(id)) {
          seen.add(id)
          yield id
        }
      }
    }

    for (const key of ['phrase', 'match'] as const) {
      for (const id of matches(queries.map((query) => query[key]))) {
        yield this.excerpts[id - 1]!
      }
    }
    if (!seen.size) {
      const fallback = terms.flatMap((term) => buildLexicalFallbackQueries(term, term))
      for (const id of matches(fallback.map((term) => fullTextQuery(tokenizeQuery(term)).match).filter(Boolean))) {
        yield this.excerpts[id - 1]!
      }
    }
  }

  /**
   * Release indexed tokens as soon as the introduction turn ends.
   */
  public close(): void {
    this.db.close()
  }
}
