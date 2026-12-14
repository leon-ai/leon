/**
 * Ease a scroll to its destination, yielding immediately to the owner.
 * Callers handle initial placement and decide when motion is appropriate.
 */
export function animateScroll(
  viewport: HTMLElement, axis: 'scrollTop' | 'scrollLeft', end: number, duration: number
): () => void {
  const start = viewport[axis]
  const events = new AbortController()
  let frame: number
  let startedAt: number | undefined

  function stop(): void {
    cancelAnimationFrame(frame)
    events.abort()
  }

  function tick(now: number): void {
    startedAt ??= now
    const progress = Math.min(1, (now - startedAt) / duration)
    viewport[axis] = start + (end - start) * (.5 - .5 * Math.cos(Math.PI * progress))
    if (progress < 1) {
      frame = requestAnimationFrame(tick)
    } else {
      stop()
    }
  }

  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'focusin']) {
    viewport.addEventListener(event, stop, { passive: true, signal: events.signal })
  }
  frame = requestAnimationFrame(tick)
  return stop
}
