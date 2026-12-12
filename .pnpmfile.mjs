import { configureRegionalPnpm } from './bridges/runtime/nodejs/download-region.js'

export const hooks = {
  /**
   * Allow Leon's TypeScript pin for QMD without forwarding the peer override
   * to standalone bridge, skill and tool installs.
   */
  updateConfig(config) {
    return configureRegionalPnpm({
      ...config,
      overrides: {
        ...config.overrides,
        '@tobilu/qmd@2.9.0>typescript:peer': '^5.9.3 || 6.0.2'
      }
    })
  }
}
