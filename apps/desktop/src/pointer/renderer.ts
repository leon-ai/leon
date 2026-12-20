import { BATCH_GLIDE_MS, createComputerUsePointer } from '../../../../aurora/src/v2/components/computer-use-pointer/computer-use-pointer'
import type { DesktopPointerEvent } from '../../../../bridges/runtime/nodejs/desktop-pointer'

const pointer = createComputerUsePointer(document.body)
const MIN_VISIBLE_MS = 300

// The host supplies display-local coordinates only. Keep the document
// independent of the web client, its session and its current navigation.
Object.assign(window, {
  async movePointer(event: DesktopPointerEvent): Promise<void> {
    pointer.reset(event.from ?? event)
    // Keep the initial approach visible. Reuse the timed path for subsequent hops.
    const from = event.from
    if (from && event.batch && event.batch !== 'first') {
      await new Promise<void>((resolve) => pointer.dragTo(from, event, BATCH_GLIDE_MS, resolve))
      return
    }
    await new Promise<void>((resolve) => pointer.moveTo(event, resolve))
  },
  async dragPointer(event: Required<Pick<DesktopPointerEvent, 'from' | 'durationMs' | 'x' | 'y'>>): Promise<void> {
    await new Promise<void>((resolve) => pointer.dragTo(event.from, event, event.durationMs, resolve))
  },
  async finishPointer(click: boolean): Promise<void> {
    if (click) {
      pointer.pulse()
    }
    const waves = document.getAnimations()
    if (waves.length) {
      await Promise.allSettled(waves.map((wave) => wave.finished))
    } else {
      await new Promise((resolve) => setTimeout(resolve, MIN_VISIBLE_MS))
    }
  }
})
