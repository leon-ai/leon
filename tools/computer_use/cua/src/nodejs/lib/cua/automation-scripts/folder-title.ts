import { runAutomationScript } from './automation'

// Resolve system folder translations from the OS. A translated title is only
// a candidate and must still match a unique live menu and window label.
const MACOS_FOLDER_TITLE = `
ObjC.import('Foundation')
function run([requested]) {
  const directory = $.NSSearchPathForDirectoriesInDomains($.NSCoreServiceDirectory, $.NSSystemDomainMask, true).firstObject
  const table = 'SystemFolderLocalizations'
  const bundle = $.NSBundle.bundleWithPath(directory.stringByAppendingPathComponent(table))
  const keys = new Set()
  for (const language of ObjC.deepUnwrap(bundle.localizations)) {
    const file = bundle.pathForResourceOfTypeInDirectoryForLocalization(table, 'strings', '', language)
    if (!file.js) continue
    const names = $.NSDictionary.dictionaryWithContentsOfFile(file)
    for (const key of ObjC.deepUnwrap(names.allKeysForObject(requested))) keys.add(key)
    if (keys.size > 1) return
  }
  if (keys.size === 1) return ObjC.unwrap(bundle.localizedStringForKeyValueTable([...keys][0], '', table))
}
`

/** Map an unambiguous system folder name to the device language. */
export async function localizeFolderTitle(title: string, signal?: AbortSignal): Promise<string | null> {
  const output = await runAutomationScript(MACOS_FOLDER_TITLE, [title], signal)
  return output || null
}
