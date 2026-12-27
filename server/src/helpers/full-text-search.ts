/**
 * Treat search terms as literal prefixes. SQLite operators belong to the
 * query builder, even when a user or the model supplies punctuation.
 */
export function fullTextQuery(terms: string[]): { match: string, phrase: string } {
  const words = terms.map((term) => `"${term.replaceAll('"', '""')}"*`)

  return {
    match: [...new Set(words)].join(' AND '),
    phrase: words.join(' + ')
  }
}
