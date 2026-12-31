import type { CuaExecutionContext as ToolExecutionContext,
  CompactedComputerUseResult,
  PreferredApplicationsResolver,
  StructuredComputerUseFailure
} from './types'

import {
  COMPUTER_USE_APP_QUERY_PARAMETER,
  COMPUTER_USE_APP_QUERIES_PARAMETER,
  COMPUTER_USE_APP_RESULT_LIMIT,
  COMPUTER_USE_APP_WINDOW_LIMIT,
  COMPUTER_USE_WINDOW_RESULT_LIMIT
} from './constants'
import { asRecord, getApplicationIdentity, hasText } from './utils'

/**
 * Compacts driver payloads into bounded, model-facing observations.
 */
export class ComputerUseResultCompactor {
  public constructor(
    private readonly preferredApplicationsResolver: PreferredApplicationsResolver
  ) {}

  public compact(
    input: ToolExecutionContext,
    action: string,
    result: Record<string, unknown>
  ): CompactedComputerUseResult {
    if (action === 'list_apps' && Array.isArray(result['apps'])) {
      return this.compactApplicationResult(input, result)
    }
    if (action === 'list_windows' && Array.isArray(result['windows'])) {
      return this.compactWindowResult(result)
    }
    if (action === 'get_window_state' && (
      Array.isArray(result['elements']) ||
      hasText(result['tree_markdown']) ||
      hasText(result['tree_diff'])
    )) {
      return this.compactWindowState(input, result)
    }
    return { result, changed: false }
  }

  /**
   * Keeps shared batch recovery advice once while retaining distinct step diagnostics.
   */
  public compactSequenceRecovery(result: Record<string, unknown>): Record<string, unknown> {
    const recovery = result['recovery']
    const steps = result['steps']
    if (!hasText(recovery) || !Array.isArray(steps)) {
      return result
    }

    let changed = false
    const compactedSteps = steps.map((value) => {
      const step = asRecord(value)
      if (!step || step['recovery'] !== recovery) {
        return value
      }

      // The batch already carries this exact text; keep every other field.
      const compacted = { ...step }
      delete compacted['recovery']
      changed = true
      return compacted
    })

    return changed ? { ...result, steps: compactedSteps } : result
  }

  public getStructuredFailure(
    result: Record<string, unknown> | null
  ): StructuredComputerUseFailure | null {
    if (!result) return null
    if (result['screenshot_frame_valid'] === false) {
      const captureError = asRecord(result['screenshot_error'])
      return {
        code: hasText(captureError?.['code']) ? captureError['code'] : 'capture_failed',
        message: hasText(captureError?.['reason']) ? captureError['reason'] : 'The requested window screenshot is unavailable. Refresh list_windows and observe the current pid/window_id before pixel input.'
      }
    }
    const refusal = asRecord(result['refusal'])
    if (refusal) {
      return {
        ...(hasText(refusal['code']) ? { code: refusal['code'] } : {}),
        message: hasText(refusal['message'])
          ? refusal['message']
          : 'Computer-use action was refused.'
      }
    }

    const escalation = asRecord(result['escalation'])
    // Background typing can request escalation merely because its effect is
    // unverified. Keep the batch running unless delivery actually failed or
    // was partial; its final observation verifies the intended effect.
    if (
      result['effect'] === 'partial' ||
      (escalation?.['reason'] === 'delivery_failed' &&
        (result['effect'] !== 'unverifiable' ||
          result['success'] === false ||
          result['status'] === 'error'))
    ) {
      return {
        code: 'delivery_failed',
        message: 'Input delivery failed or was partial; inspect the resulting state before retrying.'
      }
    }
    if (
      !hasText(result['code']) ||
      (!escalation &&
        Object.keys(result).length !== 1 &&
        result['success'] !== false &&
        result['status'] !== 'error' &&
        result['code'] !== 'delivery_failed')
    ) {
      return null
    }

    // Cua can return a bare error code with a successful process exit status.
    // Do not report a rejected action as a successful tool invocation.
    const message = [
      result['detail'],
      result['message'],
      result['suggestion'],
      result['hint'],
      result['reason'],
      escalation?.['reason']
    ].find((value) => hasText(value))

    return {
      code: result['code'],
      message: hasText(message)
        ? message
        : `Computer-use action failed: ${result['code']}.`
    }
  }

  private compactWindowResult(
    result: Record<string, unknown>
  ): CompactedComputerUseResult {
    const allWindows = (result['windows'] as unknown[])
      .map(asRecord)
      .filter((window): window is Record<string, unknown> => window !== null)
    const windows = allWindows
      .sort(
        (a, b) =>
          Number(b['is_on_screen'] === true) - Number(a['is_on_screen'] === true) ||
          Number(hasText(b['title'])) - Number(hasText(a['title']))
      )
      .slice(0, COMPUTER_USE_WINDOW_RESULT_LIMIT)
      .map((window) =>
        Object.fromEntries(
          Object.entries({
            window_id: window['window_id'],
            pid: window['pid'],
            app_name: window['app_name'],
            kind: window['kind'],
            title: window['title'],
            is_on_screen: window['is_on_screen'],
            active: window['active'],
            focused: window['focused'],
            minimized: window['minimized'],
            z_index: window['z_index'],
            bounds: window['bounds'],
            x: window['x'],
            y: window['y'],
            width: window['width'],
            height: window['height']
          }).filter(([, value]) => value !== undefined)
        )
      )

    return {
      result: {
        windows,
        total_window_count: allWindows.length,
        returned_window_count: windows.length,
        omitted_window_count: allWindows.length - windows.length
      },
      changed: true
    }
  }

  private compactWindowState(
    input: ToolExecutionContext,
    result: Record<string, unknown>
  ): CompactedComputerUseResult {
    const allElements = (Array.isArray(result['elements']) ? result['elements'] : [])
      .map(asRecord)
      .filter((element): element is Record<string, unknown> => element !== null)
    const query = String(input.parameters['query'] || '').trim().toLowerCase()
    const matchesQuery = (element: Record<string, unknown>): boolean =>
      Boolean(query) &&
      `${element['label'] || ''} ${element['value'] || ''} ${element['automation_id'] || ''}`
        .toLowerCase()
        .includes(query)
    const windowFrame = asRecord(allElements.find(
      (element) => element['role'] === 'AXWindow'
    )?.['frame'])
    // Preserve the driver's reading order, with explicit query matches first.
    // Budget the complete model result in the provider, after coordinate mapping.
    const candidates = allElements.filter((element) =>
      hasText(element['label']) || hasText(element['value']) || hasText(element['automation_id']) ||
      element['enabled'] === true || element['focused'] === true || element['selected'] === true
    ).sort(
      (a, b) => Number(matchesQuery(b)) - Number(matchesQuery(a))
    )
    const elements: Record<string, unknown>[] = []
    for (const element of candidates) {
      const compact = Object.fromEntries(
        Object.entries(element).filter(([key, value]) => {
          if (key === 'value') return value !== element['label']
          if (key === 'enabled') return value === false
          if (key === 'focused') {
            return typeof value === 'boolean'
          }
          if (key === 'selected') {
            return value === true
          }
          return ['element_token', 'role', 'label', 'automation_id'].includes(key)
        })
      )
      // macOS AX frames are screen points, not screenshot pixels. Retain them
      // internally so the provider can expose a correctly mapped pixel center.
      if (String(element['role']).startsWith('AX') && asRecord(element['frame'])) {
        compact['screen_frame'] = element['frame']
      }
      elements.push(compact)
    }
    // Keep current handles in the model's bounded observation instead of
    // truncating the AX tree into an unusable log-file preview. Full state is
    // persisted separately by the provider; omitted elements can be queried.
    const omitted = allElements.length - elements.length
    const metadata = Object.fromEntries(
      Object.entries(result).filter(([key]) =>
        ['pid', 'window_id', 'app_name', 'window_title', 'snapshot_id', 'invalidated_snapshot_ids', 'window_bounds', 'screenshot_width',
          'screenshot_height', 'screenshot_scale', 'screenshot_frame_valid', 'screenshot_error',
          'elements_complete', 'total_element_count', 'background_input', 'gnome_dropdowns', 'popover_text_fields', 'selection_pending', 'loading', 'busy', 'ready', 'web_content_pending',
          'capture_coverage', 'degraded', 'degraded_reason', 'ax_host_window_id', 'effect', 'escalation', 'off_space',
          'input_hint', 'numeric_display', 'save_panel_filename', 'file_panel_closed', 'menu_paths', 'since', 'since_status', 'diff_counts', 'focused_element',
          'truncated', 'truncation_reason', 'nodes_visited', 'nodes_pending',
          'bounds_complete', 'walk_elapsed_ms', 'timeout_ms'].includes(key)
      )
    )
    if (!metadata['window_bounds'] && windowFrame) {
      metadata['window_bounds'] = {
        x: windowFrame['x'], y: windowFrame['y'],
        width: windowFrame['w'], height: windowFrame['h']
      }
    }
    const diff = result['tree_diff']
    if (hasText(diff) || (!Array.isArray(result['elements']) && hasText(result['tree_markdown']))) {
      // Markdown trees already retain roles, values and supported actions.
      // Keep that evidence once instead of repeating it in the native summary.
      return {
        result: {
          ...metadata,
          tree_format: result['tree_format'],
          ...(hasText(diff) ? { tree_diff: diff } : { tree_markdown: result['tree_markdown'] }),
          ...(hasText(result['snapshot_id']) ? {
            element_token_format: `${result['snapshot_id']}:N for row [N]`
          } : {}),
          returned_element_count: result['returned_element_count'],
          element_count: result['element_count']
        },
        changed: true
      }
    }
    return {
      result: {
        ...metadata,
        elements,
        returned_element_count: elements.length,
        omitted_element_count: omitted,
        ...(omitted > 0
          ? {
              elements_complete: false,
              hint: 'Use get_window_state with a focused query for omitted controls. Use only current element tokens; observe again after an action.'
            }
          : {})
      },
      changed: true
    }
  }

  private compactApplicationResult(
    input: ToolExecutionContext,
    result: Record<string, unknown>
  ): CompactedComputerUseResult {
    const allApps = (result['apps'] as unknown[])
      .map(asRecord)
      .filter((app): app is Record<string, unknown> => app !== null)
    const desktopApps = allApps.filter((app) => {
      const windows = app['windows']
      return (
        app['active'] === true ||
        (Array.isArray(windows) && windows.length > 0) ||
        hasText(app['bundle_id']) ||
        hasText(app['kind']) ||
        hasText(app['launch_path'])
      )
    })
    const candidates = desktopApps.length > 0 ? desktopApps : allApps
    const query = input.parameters[COMPUTER_USE_APP_QUERY_PARAMETER]
    const queryBatch = input.parameters[COMPUTER_USE_APP_QUERIES_PARAMETER]
    const queries = [query, ...(Array.isArray(queryBatch) ? queryBatch : [])]
      .filter(hasText)
      .map((value) => value.trim().toLocaleLowerCase())
    const matchingCandidates = queries.length > 0
      ? candidates.filter((app) =>
          [app['name'], app['bundle_id'], app['launch_path']].some(
            (value) =>
              hasText(value) &&
              queries.some((term) => value.toLocaleLowerCase().includes(term))
          )
        )
      : candidates
    const preferredApplications = this.preferredApplicationsResolver(input)
    // Query filtering must not make another saved app look absent from inventory.
    const inventoriedPreferredActivities = new Set(
      candidates.flatMap((app) =>
        this.getPreferredActivities(app, preferredApplications)
      )
    )
    const seenApps = new Set<string>()
    const uniqueApps = matchingCandidates
      .map((app) => {
        const preferredFor = this.getPreferredActivities(
          app,
          preferredApplications
        )
        return preferredFor.length > 0
          ? { ...app, preferred_for: preferredFor }
          : app
      })
      .filter((app) => {
        const identity = getApplicationIdentity(app)
        if (seenApps.has(identity)) {
          return false
        }
        seenApps.add(identity)
        return true
      })
      .sort((appA, appB) => {
        const appAPreferred = Array.isArray(appA['preferred_for']) ? 1 : 0
        const appBPreferred = Array.isArray(appB['preferred_for']) ? 1 : 0
        return appBPreferred - appAPreferred
      })
    const apps = uniqueApps
      .slice(0, COMPUTER_USE_APP_RESULT_LIMIT)
      .map((app) => this.compactApplication(app))
    const preferredApps = Object.entries(preferredApplications).map(
      ([activity, appName]) => ({
        activity,
        app_name: appName,
        found_in_desktop_inventory: inventoriedPreferredActivities.has(activity)
      })
    )

    return {
      result: {
        apps,
        ...(preferredApps.length > 0 ? { preferred_apps: preferredApps } : {}),
        total_app_count: allApps.length,
        matched_app_count: uniqueApps.length,
        returned_app_count: apps.length,
        omitted_app_count: uniqueApps.length - apps.length
      },
      changed: true
    }
  }

  private compactApplication(
    app: Record<string, unknown>
  ): Record<string, unknown> {
    const windows = Array.isArray(app['windows'])
      ? app['windows']
          .map(asRecord)
          .filter((window): window is Record<string, unknown> => window !== null)
          .slice(0, COMPUTER_USE_APP_WINDOW_LIMIT)
          .map((window) => ({
            window_id: window['window_id'],
            title: window['title'],
            kind: window['kind'],
            is_on_screen: window['is_on_screen'],
            active: window['active']
          }))
      : []

    return Object.fromEntries(
      Object.entries({
        name: app['name'],
        bundle_id: app['bundle_id'],
        launch_path: app['launch_path'],
        running: app['running'],
        active: app['active'],
        last_used: app['last_used'],
        preferred_for: app['preferred_for'],
        ...(windows.length > 0 ? { windows } : {})
      }).filter(([, value]) => value !== undefined)
    )
  }

  private getPreferredActivities(
    app: Record<string, unknown>,
    preferredApplications: Record<string, string>
  ): string[] {
    const appIdentities = [app['name'], app['bundle_id'], app['launch_path']]
      .filter((value): value is string => hasText(value))
      .map((value) => value.toLocaleLowerCase())

    return Object.entries(preferredApplications).flatMap(
      ([activity, appName]) =>
        appIdentities.includes(appName.toLocaleLowerCase()) ? [activity] : []
    )
  }
}
