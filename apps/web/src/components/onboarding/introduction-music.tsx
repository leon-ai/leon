import { useEffect, useRef, useState } from 'react'

import { getPublicAssetPath } from '@/config'

const VOLUME = .4
const FADE_MS = 800
const TRACK = 'sounds/with-these-hands.mp3'

/** Start only on the owner's gesture. A new conversation never resumes audio automatically. */
export function useIntroductionMusic(active: boolean) {
  const track = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => () => {
    const audio = track.current
    if (!audio) {
      return
    }
    audio.onended = null
    track.current = null
    const start = performance.now()
    const fade = window.setInterval(() => {
      audio.volume = VOLUME * Math.max(0, 1 - (performance.now() - start) / FADE_MS)
      if (!audio.volume) {
        audio.pause()
        window.clearInterval(fade)
      }
    }, 50)
  }, [active])

  function play(): void {
    const audio = new Audio(getPublicAssetPath(TRACK))
    audio.volume = VOLUME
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
    track.current?.pause()
    track.current = null
    setPlaying(false)
  }

  return { playing, play, stop, unavailable }
}
