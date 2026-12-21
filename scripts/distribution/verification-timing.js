/**
 * Logs elapsed verification steps using a monotonic clock.
 */
export function createVerificationTimer(label) {
  let started = performance.now()
  const log = (phase, milliseconds) => {
    console.log(`${label}: ${phase} (${Math.round(milliseconds)} ms)`)
  }

  return {
    log,
    checkpoint(phase) {
      const now = performance.now()
      log(phase, now - started)
      started = now
    }
  }
}
