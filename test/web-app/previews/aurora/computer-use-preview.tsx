import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { MacPermissionStatus } from '@/components/desktop-setup/computer-use-permission'
import { MacComputerPermission } from '../../../../bridges/runtime/contracts/device-execution'
import { Button } from '../../../../aurora/src/v2'
import { BATCH_GLIDE_MS, createComputerUsePointer } from '../../../../aurora/src/v2/components/computer-use-pointer/computer-use-pointer'

import '../../../../aurora/src/v2/components/computer-use-pointer/computer-use-pointer.sass'
import './computer-use-preview.sass'

const ROUTE_PAUSE_MS = 160
const REDUCED_MOTION_PAUSE_MS = 450
const RESTING_POINT = { x: 0.18, y: 0.7 }
const CENTER_POINT = { x: 0.5, y: 0.5 }
const ROUTE = [
  { x: 0.8, y: 0.16 },
  { x: 0.69, y: 0.3 },
  { x: 0.87, y: 0.8 },
  { x: 0.22, y: 0.25 },
  RESTING_POINT
]

/** Simulates Leon's computer-use pointer inside the Aurora gallery. */
export default function ComputerUsePreview() {
  const [queryClient] = useState(() => new QueryClient())
  const stageRef = useRef<HTMLButtonElement>(null)
  const replayRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!stageRef.current) {
      return
    }

    const stage = stageRef.current
    const pointer = createComputerUsePointer(stage)
    const { diameter, reducedMotion } = pointer
    let point = RESTING_POINT
    let timer = 0
    let nextStop = ROUTE.length

    function position() {
      return {
        x: diameter / 2 + point.x * (stage.clientWidth - diameter),
        y: diameter / 2 + point.y * (stage.clientHeight - diameter)
      }
    }

    function scheduleNextStop(): void {
      const next = ROUTE[nextStop]
      if (next) {
        timer = window.setTimeout(() => {
          const from = position()
          point = next
          nextStop += 1

          // Match Desktop's initial approach, short hops and single final pulse.
          if (nextStop === 1) {
            pointer.moveTo(position(), scheduleNextStop)
          } else {
            const arrived = nextStop === ROUTE.length ? pointer.pulse : scheduleNextStop
            pointer.dragTo(from, position(), BATCH_GLIDE_MS, arrived)
          }
        }, reducedMotion.matches ? REDUCED_MOTION_PAUSE_MS : ROUTE_PAUSE_MS)
      }
    }

    function moveTo(next: typeof point): void {
      point = next
      pointer.moveTo(position(), pointer.pulse)
    }

    function selectPoint(event: MouseEvent): void {
      clearTimeout(timer)
      nextStop = ROUTE.length
      if (event.detail === 0) {
        moveTo(CENTER_POINT)
        return
      }

      const rect = stage.getBoundingClientRect()
      const x = (event.clientX - rect.left - stage.clientLeft - diameter / 2) /
        (stage.clientWidth - diameter)
      const y = (event.clientY - rect.top - stage.clientTop - diameter / 2) /
        (stage.clientHeight - diameter)
      moveTo({ x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) })
    }

    function refreshGeometry(): void {
      clearTimeout(timer)
      pointer.reset(position())
      scheduleNextStop()
    }

    replayRef.current = () => {
      nextStop = 0
      point = RESTING_POINT
      refreshGeometry()
    }

    const resize = new ResizeObserver(refreshGeometry)
    resize.observe(stage)
    stage.addEventListener('click', selectPoint)
    reducedMotion.addEventListener('change', refreshGeometry)
    refreshGeometry()

    return () => {
      pointer.destroy()
      clearTimeout(timer)
      resize.disconnect()
      stage.removeEventListener('click', selectPoint)
      reducedMotion.removeEventListener('change', refreshGeometry)
      replayRef.current = null
    }
  }, [])

  return <section className="demo-stack computer-use-preview" aria-labelledby="computer-use-preview-title">
    <header>
      <h2 id="computer-use-preview-title">Computer use overlay</h2>
      <p id="computer-use-preview-instructions">Click or tap to move Leon’s pointer. Pick another spot mid-glide to bend the trail.</p>
    </header>
    <button type="button" className="computer-use-stage" ref={stageRef}
      aria-label="Move Leon’s pointer" aria-describedby="computer-use-preview-instructions" />
    <div className="aurora-actions">
      <Button variant="secondary" onClick={() => replayRef.current?.()}>Play route</Button>
    </div>
    <QueryClientProvider client={queryClient}>
      {Object.values(MacComputerPermission).map((permission) =>
        <MacPermissionStatus key={permission} permission={permission} />)}
    </QueryClientProvider>
  </section>
}
