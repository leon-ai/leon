import { useEffect, useRef, useState } from 'react'

import { getPublicAssetPath } from '@/config'
import type { Introduction } from '@/data/onboarding'

const VOLUME = .4
const FADE_MS = 2_500
const FADE_STEP_MS = 25
const TRACK = 'sounds/with-these-hands.mp3'
// Start just before the first passage clearly audible at the onboarding volume.
const START_SECONDS = 9.5

/**
 * Prepare the bundled track silently so the owner's gesture can start it immediately.
 */
function prepareTrack(): HTMLAudioElement {
  const audio = new Audio(getPublicAssetPath(TRACK))

  audio.volume = VOLUME
  audio.currentTime = START_SECONDS

  return audio
}

/**
 * Cancel any pending media request and release the buffered track.
 */
function releaseTrack(audio: HTMLAudioElement): void {
  audio.onended = null
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

/**
 * Preload only at the music question. Playback can continue through later answers.
 */
export function useIntroductionMusic(step?: Introduction['step']) {
  const track = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const active = Boolean(step)

  useEffect(() => {
    if (step !== 'music' || track.current) {
      return
    }

    const audio = prepareTrack()

    track.current = audio

    return () => {
      // A skipped or abandoned question should leave no pending download.
      if (track.current === audio && audio.paused) {
        track.current = null
        releaseTrack(audio)
      }
    }
  }, [step])

  useEffect(() => () => {
    const audio = track.current

    if (!audio) {
      return
    }

    audio.onended = null
    track.current = null

    // Ease both ends of the transition and let playback finish fading after navigation.
    const volume = audio.volume
    const start = performance.now()
    const fade = window.setInterval(() => {
      const progress = Math.min(1, (performance.now() - start) / FADE_MS)
      audio.volume = volume * (1 + Math.cos(Math.PI * progress)) / 2

      if (progress === 1) {
        window.clearInterval(fade)
        releaseTrack(audio)
      }
    }, FADE_STEP_MS)
  }, [active])

  function play(): void {
    const audio = track.current ?? prepareTrack()

    track.current = audio
    setPlaying(true)
    audio.onended = stop
    void audio.play().catch(() => {
      if (track.current === audio) {
        stop()
        setUnavailable(true)
      }
    })
  }

  function stop(): void {
    if (track.current) {
      releaseTrack(track.current)
      track.current = null
    }

    setPlaying(false)
  }

  return { playing, play, stop, unavailable }
}
