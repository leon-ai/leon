import { advanceCaretMotion, createCaretMotion, type CaretBounds } from '../input/input-effects-motion'

/** Duration of a hop after the first point in a batch. */
export const BATCH_GLIDE_MS = 60

const GLIDE_RATE = 0.55
const BEND_RESPONSE_MS = 32
const CLICK_DISTANCE_PX = 1
let gradientSequence = 0

interface Point {
  x: number
  y: number
}

/**
 * Mount the same pointer in the gallery and the isolated Desktop surface.
 * Positions are local CSS pixels, with the dot as the hotspot.
 */
export function createComputerUsePointer(stage: HTMLElement): {
  diameter: number
  reducedMotion: MediaQueryList
  moveTo: (point: Point, arrived: () => void, settled?: () => void) => void
  dragTo: (from: Point, to: Point, durationMs: number, arrived: () => void) => void
  pulse: () => void
  reset: (point: Point) => void
  destroy: () => void
} {
  const gradient = `computer-use-blue-${++gradientSequence}`
  const layer = document.createElement('span')
  layer.setAttribute('aria-hidden', 'true')
  layer.innerHTML = `
    <svg class="computer-use-trail" aria-hidden="true">
      <defs>
        <linearGradient id="${gradient}">
          <stop stop-color="var(--pointer-blue)" />
          <stop offset=".6" stop-color="var(--pointer-blue)" stop-opacity=".45" />
          <stop offset="1" stop-color="var(--pointer-blue)" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path fill="url(#${gradient})" />
    </svg>
    <span class="computer-use-pointer" aria-hidden="true">
      <span class="loader"><span class="loader-indicator"></span></span>
    </span>`
  stage.append(layer)

  const pointer = layer.querySelector<HTMLElement>('.computer-use-pointer')!
  const trail = layer.querySelector('path')!
  const diameter = pointer.offsetWidth
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  let target: CaretBounds = { x: 0, y: 0, width: diameter, height: 0 }
  let motion = createCaretMotion(target)
  let frame = 0
  let previousTime = 0

  function paintPointer(): void {
    const tail = motion.corners[0]!
    const head = motion.corners[1]!
    const x = head.x - target.width
    const y = head.y
    const dx = tail.x - x
    const dy = tail.y - y
    const length = Math.hypot(dx, dy)

    pointer.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`
    // Draw in the direction of the tail. On turns, the circle's sideways
    // velocity pulls the middle of the ribbon away from the new heading.
    const sideways = (dx * head.velocityY - dy * head.velocityX) / (length || 1)
    const middle = length / 2
    const bend = Math.max(-middle, Math.min(middle, -sideways * BEND_RESPONSE_MS))
    const radius = diameter / 2
    trail.style.transform = `translate(${x}px, ${y}px) rotate(${Math.atan2(dy, dx)}rad)`
    trail.style.opacity = String(Math.min(1, length / diameter))
    trail.setAttribute('d', `M0,${-radius} Q${middle},${bend - radius / 4} ${length},0 Q${middle},${bend + radius / 4} 0,${radius} Z`)
  }

  function reset(point: Point): void {
    cancelAnimationFrame(frame)
    frame = 0
    pointer.classList.remove('is-clicking')
    target = { ...target, x: point.x, y: point.y }
    motion = createCaretMotion(target)
    paintPointer()
  }

  function pulse(): void {
    if (!reducedMotion.matches) {
      pointer.classList.add('is-clicking')
    }
  }

  function moveTo(
    point: Point,
    arrived: () => void,
    settled?: () => void,
    drag?: { from: Point, durationMs: number }
  ): void {
    if (reducedMotion.matches || drag?.durationMs === 0) {
      reset(point)
      arrived()
      settled?.()
      return
    }

    // Retarget the existing springs so rapid turns preserve their velocity.
    cancelAnimationFrame(frame)
    if (!frame) {
      previousTime = performance.now()
    }
    target = { ...target, x: point.x, y: point.y }
    pointer.classList.remove('is-clicking')
    let approaching = true
    const started = performance.now()
    frame = requestAnimationFrame(function animate(time) {
      const head = motion.corners[1]!
      const progress = drag ? Math.min(1, Math.max(0, time - started) / drag.durationMs) : 1
      if (drag) {
        target.x = drag.from.x + (point.x - drag.from.x) * progress
        target.y = drag.from.y + (point.y - drag.from.y) * progress
      }
      const moving = advanceCaretMotion(motion, target, (time - previousTime) * GLIDE_RATE)
      previousTime = time
      // During a drag the dot follows the driver's linear path. Only the
      // blue trail has inertia, so the hotspot never lags the dragged item.
      if (drag) {
        head.x = target.x + diameter
        head.y = target.y
        head.velocityX = head.velocityY = 0
      }
      paintPointer()

      // Release the input as soon as the dot arrives. The elastic tail can
      // finish moving independently of the native action and its feedback.
      if (approaching && progress === 1 && Math.hypot(head.x - diameter - target.x, head.y - target.y) <= CLICK_DISTANCE_PX) {
        approaching = false
        arrived()
      }
      frame = moving || progress < 1 ? requestAnimationFrame(animate) : 0
      if (!frame) {
        settled?.()
      }
    })
  }

  return {
    diameter, reducedMotion, moveTo, pulse, reset,
    dragTo(from, to, durationMs, arrived): void {
      moveTo(to, arrived, undefined, { from, durationMs })
    },
    destroy(): void {
      cancelAnimationFrame(frame)
      layer.remove()
    }
  }
}
