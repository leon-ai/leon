/**
 * Supplies a local immutable archive for diagnostics and setup previews.
 */
export function bootstrapFixture(configuration) {
  return { initialPort: configuration.initialPort, asset: async () => configuration.asset }
}
