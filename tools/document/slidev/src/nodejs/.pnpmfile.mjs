import { readFileSync } from 'node:fs'

const MINIMUM_RELEASE_AGE_MINUTES = 2_160
const PLAYWRIGHT_PACKAGE = 'playwright-chromium'
const COMPATIBILITY_OVERRIDES = {
  'floating-vue': '5.2.2',
  '@unocss/vite>magic-string': '1.4.2'
}
const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const PLAYWRIGHT_BUILD = `${PLAYWRIGHT_PACKAGE}@${manifest.dependencies[PLAYWRIGHT_PACKAGE]}`

export const hooks = {
  /**
   * Preserve dependency policy in generated projects outside the Leon workspace.
   */
  updateConfig(config) {
    const needsBuildPermission =
      !config.dangerouslyAllowAllBuilds &&
      Object.keys(config.allowBuilds ?? {}).length === 0

    return {
      ...config,
      overrides: { ...config.overrides, ...COMPATIBILITY_OVERRIDES },
      minimumReleaseAge: config.minimumReleaseAge ?? MINIMUM_RELEASE_AGE_MINUTES,
      minimumReleaseAgeStrict: config.minimumReleaseAgeStrict ?? true,
      ...(needsBuildPermission
        ? { allowBuilds: { [PLAYWRIGHT_BUILD]: true } }
        : {})
    }
  }
}
