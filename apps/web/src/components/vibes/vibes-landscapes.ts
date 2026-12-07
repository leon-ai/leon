import type {
  VibeSeason,
  VibeSolarPhase,
  VibeWeatherCondition
} from './vibes-scenes'

import { getPublicAssetPath } from '@/config'
import type { Theme } from '@/theme'

import {
  getVibeViewPath,
  PROFILE_VIBE_VIEW,
  VIBE_SCENES_PATH,
  type VibeLandscape
} from '../../../../../server/src/core/ambient/vibe-catalog'

export {
  DEFAULT_VIBE_LANDSCAPE,
  type VibeLandscape,
  type VibeLocationInput,
  type VibeLocation
} from '../../../../../server/src/core/ambient/vibe-catalog'

const VIBE_SCENE_THEME_FILE_SUFFIXES: Record<Theme, string> = {
  dark: '',
  light: '.light'
}

/**
 * Builds the canonical path used by future location-aware landscapes.
 */
export function getVibeLandscapeAssetPath(
  landscape: VibeLandscape,
  season: VibeSeason,
  weather: VibeWeatherCondition,
  solarPhase: VibeSolarPhase
): string {
  return getPublicAssetPath([
    'img/vibes/landscapes',
    getVibeViewPath(landscape),
    season,
    weather,
    `${solarPhase}.webp`
  ].join('/'))
}

/**
 * Builds the canonical path for a complete location-aware Vibes scene.
 */
export function getVibeSceneAssetPath(
  landscape: VibeLandscape | null,
  season: VibeSeason,
  weather: VibeWeatherCondition,
  solarPhase: VibeSolarPhase,
  theme: Theme
): string {
  const themeFileSuffix = VIBE_SCENE_THEME_FILE_SUFFIXES[theme]

  return getPublicAssetPath([
    VIBE_SCENES_PATH,
    landscape ? getVibeViewPath(landscape) : PROFILE_VIBE_VIEW,
    season,
    weather,
    `${solarPhase}${themeFileSuffix}.webp`
  ].join('/'))
}
