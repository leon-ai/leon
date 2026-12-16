import { runAutomationScript } from './automation'

// Read metadata only. Bundle names can differ from both the registered
// display name and the file name. Never load or execute a candidate.
const MACOS_APPLICATION_NAMES = `
ObjC.import('Foundation')
function run([payload]) {
  const { query, paths } = JSON.parse(payload)
  return JSON.stringify(paths.filter(path => {
    const bundle = $.NSBundle.bundleWithPath(path)
    if (!bundle.js) return false
    return ['CFBundleName', 'CFBundleDisplayName'].some(key => {
      const value = ObjC.unwrap(bundle.objectForInfoDictionaryKey(key))
      return typeof value === 'string' && value.trim().toLowerCase() === query
    })
  }))
}
`

/** Look up alternate names in one pass only after the live inventories missed. */
export async function findApplicationPaths(
  name: string, paths: string[], signal?: AbortSignal
): Promise<string[]> {
  if (!paths.length) return []
  const payload = JSON.stringify({ query: name, paths })
  const matches: unknown = JSON.parse(await runAutomationScript(MACOS_APPLICATION_NAMES, [payload], signal))
  return Array.isArray(matches) ? matches.filter((path) => paths.includes(path)) : []
}
