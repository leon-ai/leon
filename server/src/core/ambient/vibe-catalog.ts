const NATIONAL_LOCATION_PATH_SEGMENT = 'national'
export const PROFILE_VIBE_VIEW = 'selected'
export const VIBE_SCENES_PATH = 'img/vibes/scenes'

export interface VibeLocation {
  /**
   * Lowercase ISO 3166-1 alpha-2 country code.
   */
  countryCode: string
  /**
   * Stable lowercase locality slug supplied by the location provider.
   */
  locality?: string
}

export type VibeLocationInput = Partial<VibeLocation>

export interface VibeLandscape {
  /**
   * Stable subject identifier, allowing several views for one location.
   */
  id: string
  location: VibeLocation
}

export const DEFAULT_VIBE_LANDSCAPE = {
  id: 'main-view',
  location: {
    countryCode: 'fr',
    locality: 'my-hometown'
  }
} as const

export const DEFAULT_VIBE_VIEW_PATH = getVibeViewPath(DEFAULT_VIBE_LANDSCAPE)

export const VIBE_SOLAR_PHASES = [
  'sunrise', 'morning', 'noon', 'afternoon', 'sunset', 'blue-hour', 'night'
] as const

export const VIBE_WEATHER_CONDITIONS = [
  'clear', 'partly-cloudy', 'overcast', 'fog', 'drizzle', 'rain', 'storm', 'snow'
] as const

/**
 * Identifies the same view in release archives, the profile cache and scene URLs.
 */
export function getVibeViewPath({ location, id }: VibeLandscape): string {
  return [location.countryCode, location.locality ?? NATIONAL_LOCATION_PATH_SEGMENT, id].join('/')
}
