import { getAmbientClock } from '@/core/ambient/ambient-clock'
import { installVibePack, selectVibePack } from '@/core/ambient/vibe-packs'
import { CONFIG_MANAGER } from '@/config'
import { DateHelper } from '@/helpers/date-helper'

import { SetupUI } from './setup-ui'

/**
 * Prepares the profile's selected view for an offline first launch in the profile's season.
 */
export default async function setupVibes() {
  const { season } = getAmbientClock(new Date(), DateHelper.getTimeZone())
  const pack = selectVibePack(CONFIG_MANAGER.getConfig().vibes_view, season)

  try {
    await installVibePack(pack, () => {
      SetupUI.info(`I'm downloading my ${season} vibes artwork`)
    })
    SetupUI.success(`My ${season} vibes artwork is ready`)
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw error
    }
    SetupUI.warning(`I will retry my vibes download when you open the web app: ${error.message}`)
  }
}
