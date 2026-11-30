import { SOCKET_SERVER, TOOLKIT_REGISTRY } from '@/core'
import { getTurnClient } from '@/core/leon-interface/turn-client'
import { getActiveConversationResponseId } from '@/core/session-manager/session-context'
import { ProfileHelper } from '@/helpers/profile-helper'
import { BROWSER_USE_PERMISSION_WIDGET, COMPUTER_USE_PERMISSION_WIDGET, type BrowserUsePermissionRequest } from '@@/bridges/runtime/contracts/desktop-client'
import { BROWSER_USE_DEVICE_TOOL, BROWSER_USE_TOOL_ID, BROWSER_USE_TOOLKIT_ID, COMPUTER_USE_TOOL_ID, COMPUTER_USE_TOOLKIT_ID, ToolExecutionTarget } from '@@/bridges/runtime/contracts/device-execution'
import { TurnClientType } from '@@/bridges/runtime/contracts/turn-client'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getConversationDevice } from './device-context'
import { readPairedDevice } from './device-pairing'
import { SATELLITE_REGISTRY } from './satellite-registry'

export const COMPUTER_USE_PERMISSION_REQUIRED = 'The owner can click Enable computer use in Leon Desktop and confirm the native dialog. Desktop will use this computer automatically on the next request.'
export const BROWSER_USE_PERMISSION_REQUIRED = 'The selected device needs Browser Use permission. The owner can use the browser access card to continue.'

/**
 * Offers the local permission action when the Desktop turn has no device.
 * Displaying the action grants no access or control to the server.
 */
export function showComputerUsePermission(): boolean {
  const responseId = getActiveConversationResponseId()
  if (!responseId || getTurnClient().type !== TurnClientType.Desktop ||
    ProfileHelper.isToolDisabled(COMPUTER_USE_TOOL_ID, COMPUTER_USE_TOOLKIT_ID) ||
    TOOLKIT_REGISTRY.getToolExecutionTarget(COMPUTER_USE_TOOLKIT_ID, COMPUTER_USE_TOOL_ID) !== ToolExecutionTarget.Device ||
    TOOLKIT_REGISTRY.getToolDeviceSelection(COMPUTER_USE_TOOLKIT_ID, COMPUTER_USE_TOOL_ID)) {
    return false
  }

  const id = `computer-use-permission-${responseId}`
  SOCKET_SERVER.emitAnswerToChatClients({
    id, replaceMessageId: id, responseId, widget: COMPUTER_USE_PERMISSION_WIDGET,
    historyMode: 'system_widget', supportedEvents: [],
    fallbackText: 'I need permission to use this computer.',
    componentTree: { component: 'WidgetWrapper', id, props: { children: [] }, events: [] }
  })

  return true
}

/**
 * Offers browser permission only for a connected, paired device missing that grant.
 */
export function showBrowserUsePermission(): boolean {
  const responseId = getActiveConversationResponseId()
  const { type } = getTurnClient()
  if (!responseId || (type !== TurnClientType.Desktop && type !== TurnClientType.Web) ||
    ProfileHelper.isToolDisabled(BROWSER_USE_TOOL_ID, BROWSER_USE_TOOLKIT_ID) ||
    TOOLKIT_REGISTRY.getToolExecutionTarget(BROWSER_USE_TOOLKIT_ID, BROWSER_USE_TOOL_ID) !== ToolExecutionTarget.Device) {
    return false
  }

  const deviceId = TOOLKIT_REGISTRY.getToolDeviceSelection(BROWSER_USE_TOOLKIT_ID, BROWSER_USE_TOOL_ID)
  const conversationDevice = getConversationDevice()
  if (!deviceId || (conversationDevice && conversationDevice !== deviceId)) {
    return false
  }

  const profile = getActiveProfileName()
  const device = readPairedDevice(profile, deviceId)
  if (!device || device.tools.includes(BROWSER_USE_DEVICE_TOOL) || !SATELLITE_REGISTRY.getConnection(profile, deviceId)) {
    return false
  }

  const id = `browser-use-permission-${responseId}`
  const props: BrowserUsePermissionRequest = { deviceId, deviceName: device.name }
  SOCKET_SERVER.emitAnswerToChatClients({
    id, replaceMessageId: id, responseId, widget: BROWSER_USE_PERMISSION_WIDGET,
    historyMode: 'system_widget', supportedEvents: [],
    fallbackText: 'I need permission to use the configured browser. You can allow browser access in Leon Desktop.',
    componentTree: { component: 'WidgetWrapper', id, props, events: [] }
  })

  return true
}
