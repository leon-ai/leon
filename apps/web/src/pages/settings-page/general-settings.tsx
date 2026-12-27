import { useState } from 'react'

import {
  getStoredSoundsEnabled, saveSoundsEnabled, saveSessionSuggestionsEnabled, useSessionSuggestionsEnabled
} from '@/theme'
import { previewCompletionSound } from '@/utils/sounds'
import { Switch } from '../../../../../aurora/src/v2/components/switch'

import { SettingRow, SettingSection } from './setting-section'

/**
 * Applies desktop and browser preferences as soon as they change.
 */
export function GeneralSettings() {
  const suggestions = useSessionSuggestionsEnabled()
  const [sounds, setSounds] = useState(getStoredSoundsEnabled)

  return <div className="settings-sections">
    <SettingSection title="Conversations">
      <SettingRow id="settings-session-suggestions" label="New session suggestions"
        description="Show ideas for new sessions based on our conversations and my memory.">
        <Switch label="New session suggestions" checked={suggestions} standalone onChange={(event) => {
          saveSessionSuggestionsEnabled(event.currentTarget.checked)
        }} />
      </SettingRow>
    </SettingSection>
    <SettingSection title="Sounds">
      <SettingRow id="settings-sounds" label="App sounds" description={<>
        <button type="button" className="inline-link" disabled={!sounds} onClick={previewCompletionSound}>Play a sound</button>
        {' '}when I finish a response.
      </>}>
        <Switch label="App sounds" checked={sounds} standalone onChange={(event) => {
          saveSoundsEnabled(event.currentTarget.checked)
          setSounds(event.currentTarget.checked)
        }} />
      </SettingRow>
    </SettingSection>
  </div>
}
