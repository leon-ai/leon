import { Tool } from '@sdk/base-tool'
import { ToolkitConfig } from '@sdk/toolkit-config'
import type { ToolRuntimeProgress } from '@sdk/tool-runtime-types'
import { ToolRuntimeLifetime } from '@bridge/tool-runtime-types'
import { LEON_PROFILE_NAME } from '@/leon-roots'
import { CuaRuntime } from './lib/cua-runtime'
import { PointerHost } from './lib/cua-pointer-host'
import { COMPUTER_USE_OPEN_APP_NAME } from './lib/action-contract'
import { CuaDesktopSetup } from './lib/cua/cua-desktop-setup'
import { createCuaDriverAdapter } from './lib/cua/cua-driver-adapter'

// Resource caches use filenames, so each helper revision needs a distinct key.
const GNOME_RESOURCE = 'gnome_wayland_v13'

/**
 * Owns desktop setup, native sessions and Cua actions inside the standard tool runtime.
 */
export default class CuaTool extends Tool {
  public readonly runtimeLifetime = ToolRuntimeLifetime.Idle
  public get toolName(): string { return 'cua' }
  public get toolkit(): string { return 'computer_use' }
  public get description(): string { return 'Observe and operate graphical desktop applications with Cua.' }

  private readonly pointerHost = new PointerHost()
  private readonly desktopSetup = new CuaDesktopSetup(() => this.getResourcePath(GNOME_RESOURCE))
  private readonly runtime = new CuaRuntime((input) => createCuaDriverAdapter(input, this.desktopSetup))

  public constructor() {
    super()
    this.settings = ToolkitConfig.loadToolSettings(this.toolkit, this.toolName)
  }

  /**
   * Preserve normal SDK calls and bridge-supplied additional named parameters.
   */
  private async invoke(action: string, parameters: Record<string, unknown>): Promise<Record<string, unknown>> {
    const context = this.executionContext
    const profileName = context?.profileName ?? LEON_PROFILE_NAME
    const activity = {
      ...(context?.signal ? { signal: context.signal } : {}),
      onProgress: (progress: ToolRuntimeProgress): void => {
        this.log(progress.message)
      }
    }

    const result = await this.runtime.execute({
      toolkitId: this.toolkit, toolId: this.toolName, functionName: action,
      parameters: context?.functionName === action && Object.keys(context.parameters).length
        ? context.parameters : Object.fromEntries(Object.entries(parameters).filter(([, value]) => value != null)),
      profileName,
      getPointerHost: () => this.pointerHost.start(profileName),
      conversationSessionId: context?.conversationSessionId ?? process.env['LEON_SESSION_ID'] ?? null,
      ...activity,
      getDriverPath: async (purpose) => {
        const binary = await this.getBinaryPath('cua-driver')
        if (purpose === 'live') {
          await this.desktopSetup.ensureLive(binary, {
            ...activity,
            onProgress: context?.onProgress ?? activity.onProgress
          })
        }
        return binary
      },
      retainWorker: () => this.retainWorker(),
      getSettings: () => {
        this.settings = ToolkitConfig.loadToolSettings(this.toolkit, this.toolName, {}, true)
        return this.settings
      }
    })
    this.attachModelFiles(result.modelFiles ?? [])
    // The executing device can have a different OS from the Leon server.
    return { ...result.output, platform: process.platform, success: result.success,
      ...(result.success ? {} : { error: result.message }) }
  }

  /**
   * Hide native overlays and release retained sessions on worker shutdown.
   */
  public async dispose(): Promise<void> {
    try {
      await this.runtime.dispose()
    } finally {
      await this.pointerHost.close()
    }
  }

  /**
   * Execute list apps through the retained Cua runtime.
   */
  public async list_apps(query?: unknown, queries?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('list_apps', { query, queries })
  }

  /**
   * Execute list windows through the retained Cua runtime.
   */
  public async list_windows(
    on_screen_only?: unknown,
    pid?: unknown,
    app?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('list_windows', { on_screen_only, pid, app })
  }

  /**
   * Observe the current, named application or exact window without activating it.
   */
  public async observe(
    query?: unknown,
    app_name?: unknown,
    pid?: unknown,
    window_id?: unknown,
    include_screenshot?: unknown,
    since?: unknown,
    window_title?: unknown,
    live?: boolean
  ): Promise<Record<string, unknown>> {
    return this.invoke('observe', {
      query,
      app_name,
      pid,
      window_id,
      include_screenshot,
      since,
      window_title,
      live
    })
  }

  /**
   * Execute health report through the retained Cua runtime.
   */
  public async health_report(include?: unknown, skip?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('health_report', { include, skip })
  }

  /**
   * Execute get window state through the retained Cua runtime.
   */
  public async get_window_state(
    include_screenshot?: unknown,
    max_depth?: unknown,
    max_elements?: unknown,
    pid?: unknown,
    query?: unknown,
    window_id?: unknown,
    settle_ms?: unknown,
    include_accessibility_tree?: unknown,
    timeout_ms?: unknown,
    since?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('get_window_state', {
      include_screenshot,
      max_depth,
      max_elements,
      pid,
      query,
      window_id,
      settle_ms,
      include_accessibility_tree,
      timeout_ms,
      since
    })
  }

  /**
   * Execute zoom through the retained Cua runtime.
   */
  public async zoom(pid?: unknown, window_id?: unknown, x1?: unknown, x2?: unknown, y1?: unknown, y2?: unknown, purpose?: unknown, scope?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('zoom', { pid, window_id, x1, x2, y1, y2, purpose, scope })
  }

  /**
   * Invoke an observed Copy control and verify the clipboard in one serialized operation.
   */
  public async copy_text(pid?: unknown, window_id?: unknown, action?: unknown, parameters?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('copy_text', { pid, window_id, action, parameters })
  }

  /**
   * Execute verify state through the retained Cua runtime.
   */
  public async verify_state(expect?: unknown, include_screenshot?: unknown, pid?: unknown, stable_samples?: unknown, timeout_ms?: unknown, window_id?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('verify_state', { expect, include_screenshot, pid, stable_samples, timeout_ms, window_id })
  }

  /**
   * Execute get desktop state through the retained Cua runtime.
   */
  public async get_desktop_state(settle_ms?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('get_desktop_state', { settle_ms })
  }

  /**
   * Execute move cursor through the retained Cua runtime.
   */
  public async move_cursor(target?: unknown, x?: unknown, y?: unknown, capture_after?: unknown, settle_ms?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('move_cursor', { target, x, y, capture_after, settle_ms })
  }

  /**
   * Execute launch app through the retained Cua runtime.
   */
  public async launch_app(additional_arguments?: unknown, bundle_id?: unknown, launch_path?: unknown, name?: unknown, urls?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('launch_app', { additional_arguments, bundle_id, launch_path, name, urls })
  }

  /** Opens a registered application and optionally returns its first usable window. */
  public async open_app(
    app_name?: unknown, bundle_id?: unknown, capture_after?: unknown, wait_for_rows?: unknown,
    menu_destination?: unknown, new_document?: unknown, shortcut?: unknown, folder_path?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke(COMPUTER_USE_OPEN_APP_NAME, {
      app_name, bundle_id, capture_after, wait_for_rows, menu_destination, new_document, shortcut, folder_path
    })
  }

  /**
   * Execute bring to front through the retained Cua runtime.
   */
  public async bring_to_front(pid?: unknown, window_id?: unknown, capture_after?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('bring_to_front', { pid, window_id, capture_after })
  }

  /**
   * Execute invoke menu through the retained Cua runtime.
   */
  public async invoke_menu(
    path?: unknown, pid?: unknown, window_id?: unknown, wait_for_title?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('invoke_menu', { path, pid, window_id, wait_for_title })
  }

  /**
   * Execute click through the retained Cua runtime.
   */
  public async click(
    capture_after?: unknown,
    button?: unknown,
    count?: unknown,
    element_token?: unknown,
    modifier?: unknown,
    pid?: unknown,
    scope?: unknown,
    target?: unknown,
    window_id?: unknown,
    x?: unknown,
    y?: unknown,
    settle_ms?: unknown,
    action?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('click', {
      action,
      capture_after,
      button,
      count,
      element_token,
      modifier,
      pid,
      scope,
      target,
      window_id,
      x,
      y,
      settle_ms
    })
  }

  /**
   * Execute drag through the retained Cua runtime.
   */
  public async drag(
    capture_after?: unknown,
    button?: unknown,
    duration_ms?: unknown,
    from_x?: unknown,
    from_y?: unknown,
    modifier?: unknown,
    pid?: unknown,
    scope?: unknown,
    steps?: unknown,
    target?: unknown,
    to_x?: unknown,
    to_y?: unknown,
    window_id?: unknown,
    settle_ms?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('drag', {
      capture_after,
      button,
      duration_ms,
      from_x,
      from_y,
      modifier,
      pid,
      scope,
      steps,
      target,
      to_x,
      to_y,
      window_id,
      settle_ms
    })
  }

  /** Drag between two controls from the same observed window. */
  public async drag_elements(
    pid: number,
    window_id: number,
    from_element_token: string,
    to_element_token: string
  ): Promise<Record<string, unknown>> {
    return this.invoke('drag_elements', { pid, window_id, from_element_token, to_element_token })
  }

  /**
   * Execute scroll through the retained Cua runtime.
   */
  public async scroll(
    capture_after?: unknown,
    amount?: unknown,
    by?: unknown,
    direction?: unknown,
    element_token?: unknown,
    pid?: unknown,
    scope?: unknown,
    target?: unknown,
    window_id?: unknown,
    x?: unknown,
    y?: unknown,
    settle_ms?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('scroll', {
      capture_after,
      amount,
      by,
      direction,
      element_token,
      pid,
      scope,
      target,
      window_id,
      x,
      y,
      settle_ms
    })
  }

  /**
   * Execute type text through the retained Cua runtime.
   */
  public async type_text(
    capture_after?: unknown,
    element_token?: unknown,
    pid?: unknown,
    scope?: unknown,
    target?: unknown,
    text?: unknown,
    window_id?: unknown,
    x?: unknown,
    y?: unknown,
    settle_ms?: unknown,
    mode?: unknown,
    method?: unknown,
    delay_ms?: unknown,
    literal?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('type_text', {
      capture_after,
      element_token,
      pid,
      scope,
      target,
      text,
      window_id,
      x,
      y,
      settle_ms,
      mode,
      method,
      delay_ms,
      literal
    })
  }

  /**
   * Execute press key through the retained Cua runtime.
   */
  public async press_key(
    capture_after?: unknown,
    element_token?: unknown,
    key?: unknown,
    modifiers?: unknown,
    pid?: unknown,
    scope?: unknown,
    target?: unknown,
    window_id?: unknown,
    x?: unknown,
    y?: unknown,
    settle_ms?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('press_key', {
      capture_after,
      element_token,
      key,
      modifiers,
      pid,
      scope,
      target,
      window_id,
      x,
      y,
      settle_ms
    })
  }

  /**
   * Execute hotkey through the retained Cua runtime.
   */
  public async hotkey(
    capture_after?: unknown,
    element_token?: unknown,
    keys?: unknown,
    pid?: unknown,
    scope?: unknown,
    target?: unknown,
    window_id?: unknown,
    x?: unknown,
    y?: unknown,
    settle_ms?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('hotkey', {
      capture_after,
      element_token,
      keys,
      pid,
      scope,
      target,
      window_id,
      x,
      y,
      settle_ms
    })
  }

  /**
   * Execute perform actions through the retained Cua runtime.
   */
  public async perform_actions(
    capture_after?: unknown,
    steps?: unknown,
    target?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('perform_actions', { capture_after, steps, target })
  }

  /** Press a sequence of uniquely named buttons in a single observed window. */
  public async press_buttons(
    pid: unknown, window_id: unknown, buttons: unknown, finish_if_saved?: unknown, finish_if_number?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('press_buttons', { pid, window_id, buttons, finish_if_saved, finish_if_number })
  }

  /** Stage both fields on a visible Save sheet and return it for verification. */
  public async prepare_save(
    pid: unknown, window_id: unknown, filename: unknown, directory: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('prepare_save', { pid, window_id, filename, directory })
  }

  /**
   * Focuses once and executes semantic or keyboard steps on one exact target.
   */
  public async act(
    capture_after?: unknown,
    focus?: unknown,
    steps?: unknown,
    target?: unknown,
    follow_new_window?: unknown,
    buttons?: unknown,
    file_panel?: unknown,
    open_path?: unknown,
    select?: unknown,
    finish_if_verified?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('act', { capture_after, focus, steps, target, follow_new_window, buttons, file_panel, open_path, select, finish_if_verified })
  }

  /**
   * Execute set value through the retained Cua runtime.
   */
  public async set_value(
    element_token?: unknown,
    pid?: unknown,
    value?: unknown,
    window_id?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('set_value', {
      element_token,
      pid,
      value,
      window_id
    })
  }

  /**
   * Execute clipboard read through the retained Cua runtime.
   */
  public async clipboard_read(include_text?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('clipboard_read', { include_text })
  }

  /**
   * Execute clipboard write through the retained Cua runtime.
   */
  public async clipboard_write(file_path?: unknown, image_path?: unknown, text?: unknown): Promise<Record<string, unknown>> {
    return this.invoke('clipboard_write', { file_path, image_path, text })
  }

  /**
   * Execute start recording through the retained Cua runtime.
   */
  public async start_recording(
    record_video?: unknown,
    include_accessibility_tree?: unknown,
    state_timeout_ms?: unknown
  ): Promise<Record<string, unknown>> {
    return this.invoke('start_recording', {
      record_video,
      include_accessibility_tree,
      state_timeout_ms
    })
  }

  /**
   * Execute stop recording through the retained Cua runtime.
   */
  public async stop_recording(): Promise<Record<string, unknown>> {
    return this.invoke('stop_recording', {  })
  }

}
