import type { ComputerUseDriver, CuaToolResult } from '../types'

/**
 * The private worker accepts a badge but no theme or motion settings.
 * Keep catalog calls on the driver's implicit session.
 */
export async function startCuaSession(
  driver: ComputerUseDriver,
  session?: string
): Promise<CuaToolResult> {
  const parameters = {
    session,
    ...(session && driver.nativePointer && { cursor_badge: { show_session_label: false } })
  }

  return driver.callTool('start_session', JSON.stringify(parameters))
}
