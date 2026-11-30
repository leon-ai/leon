import { useState } from 'react'

import { Button } from '@/components/button'
import { Icon } from '@/components/icon'
import { getStoredAccent, getStoredColorScheme, saveAccent, saveColorScheme } from '@/theme'
import { Segmented } from '../../../../../aurora/src/v2/components/segmented'
import { ACCENT_COLORS } from '../../../../../bridges/runtime/contracts/workspace'
import '@/components/workspace-dialog/workspace-dialog.sass'
import { SettingRow, SettingSection } from './setting-section'

const COLOR_SCHEMES = [
  { value: 'system', label: 'System', icon: <Icon name="computer-line" /> },
  { value: 'light', label: 'Light', icon: <Icon name="sun-line" /> },
  { value: 'dark', label: 'Dark', icon: <Icon name="moon-line" /> }
] as const

/**
 * Keeps the initial appearance controls small and shares their palette with projects.
 */
export function AppearanceSettings() {
  const [scheme, setScheme] = useState(getStoredColorScheme)
  const [accent, setAccent] = useState(getStoredAccent)

  return <SettingSection title="Theme">
    <SettingRow id="settings-color-mode" label="Color mode" description="Choose a light or dark theme, or follow your system.">
      <Segmented label="Color mode" options={COLOR_SCHEMES} value={scheme} onValueChange={(value) => {
        const selection = COLOR_SCHEMES.find((option) => option.value === value)
        if (selection) {
          void saveColorScheme(selection.value).then((applied) => {
            if (applied) {
              setScheme(selection.value)
            }
          })
        }
      }} />
    </SettingRow>
    <SettingRow id="settings-accent-color" label="Accent color" description="Choose a highlight color for buttons and selected controls.">
      <div className="workspace-color-options">
        {ACCENT_COLORS.map((choice) => <Button key={choice.id} size="sm" ariaLabel={choice.label} tooltipMessage={choice.label}
          ariaPressed={accent === choice.id} className="workspace-color" onClick={() => {
            saveAccent(choice.id)
            setAccent(choice.id)
          }} icon={<span className="workspace-color-dot" data-workspace-color={choice.id} />} />)}
      </div>
    </SettingRow>
  </SettingSection>
}
