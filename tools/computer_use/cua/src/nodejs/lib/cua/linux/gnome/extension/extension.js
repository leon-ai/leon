// SPDX-License-Identifier: MIT
// Window geometry and actor capture adapted from trycua/cua's WinRects.
// Copyright (c) 2025 Cua AI, Inc. See LICENSE.md.
// Leon exposes only the window subset and requires a per-worker grant.
import Clutter from 'gi://Clutter'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Shell from 'gi://Shell'
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import { ModalDialog } from 'resource:///org/gnome/shell/ui/modalDialog.js'
import { MessageDialogContent } from 'resource:///org/gnome/shell/ui/dialog.js'

const BUS_NAME = 'org.cua.WinRects'
const OBJECT_PATH = '/org/cua/WinRects'
const WINDOW_API = 9
const ROUNDING_EFFECT = 'Rounded Corners Effect'
const MAX_BYTES = 32 * 1_024 * 1_024
const REQUEST_MS = 30_000
const CONNECT_US = 10_000_000
const DBUS = 'org.freedesktop.DBus'
const INTERFACE = `<node><interface name="${BUS_NAME}">
  <method name="GetVersion"><arg type="u" direction="out"/></method>
  <method name="RequestWindowAccess">
    <arg type="u" direction="in"/><arg type="b" direction="out"/>
  </method>
  <method name="RequestProfileAccess">
    <arg type="u" direction="in"/><arg type="s" direction="in"/>
    <arg type="s" direction="in"/><arg type="b" direction="out"/>
  </method>
  <method name="GetRects"><arg type="s" direction="out"/></method>
  <method name="Activate"><arg type="u" direction="in"/><arg type="b" direction="out"/></method>
  <method name="CaptureWindow">
    <arg type="u" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="out"/>
  </method>
</interface></node>`

function available() {
  return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter &&
    !Main.overview.visible && Main.modalCount === 0
}

// Linux can recycle a PID while a permission dialog is open. Field 22
// is the start time. The parenthesized command can contain spaces and ')'.
function workerIdentity(pid) {
  const [, bytes] = GLib.file_get_contents(`/proc/${pid}/stat`)
  const stat = new TextDecoder().decode(bytes)
  const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  if (!started) {
    throw new Error('The worker is unavailable.')
  }

  return { started, executable: GLib.file_read_link(`/proc/${pid}/exe`) }
}

// Only a dedicated tool worker can pair. The executable or its arguments
// alone never grant access. The local account owns the per-profile secret.
function profileGrant(pid, scope) {
  if (!/^[a-f0-9]{64}$/.test(scope)) {
    return null
  }
  const [, bytes] = GLib.file_get_contents(`/proc/${pid}/cmdline`)
  const args = new TextDecoder().decode(bytes).split('\0')
  if (args.slice(-7).join(' ') !== '--runtime tool --toolkit computer_use --tool cua ') {
    return null
  }

  return Gio.File.new_for_path(GLib.build_filenamev([
    GLib.get_user_config_dir(), 'leon-window-access', scope
  ]))
}

function matchesGrant(file, scope, proof, pid, worker) {
  if (!file || !proof) {
    return false
  }
  try {
    const [, secret] = file.load_contents(null)
    const message = JSON.stringify([scope, String(pid), worker.started, worker.executable])
    return secret.length === 64 && proof === GLib.compute_hmac_for_string(
      GLib.ChecksumType.SHA256, secret, message, -1)
  } catch {
    return false
  }
}

function remember(file) {
  const directory = file.get_parent()
  if (!directory.query_exists(null)) {
    directory.make_directory_with_parents(null)
    directory.set_attribute_uint32('unix::mode', 0o700, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
  }
  const secret = (GLib.uuid_string_random() + GLib.uuid_string_random()).replaceAll('-', '')
  file.replace_contents(new TextEncoder().encode(secret), null, false,
    Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null)
}

function targetActor(id) {
  return global.get_window_actors().find((actor) =>
    actor.meta_window?.get_stable_sequence() === id)
}

// Rounded Window Corners paints into a separate offscreen buffer. Its
// shader can leave an actor-only capture fully transparent. Suspend just
// this decoration for the synchronous paint, before yielding to Shell.
function paintWindow(actor) {
  const effect = actor.get_effect(ROUNDING_EFFECT) ??
    actor.get_first_child()?.get_effect(ROUNDING_EFFECT)
  const rounded = effect?.get_enabled()

  try {
    if (rounded) {
      effect.set_enabled(false)
    }
    return actor.paint_to_content(null)?.get_texture()
  } finally {
    if (rounded) {
      effect.set_enabled(true)
    }
  }
}

function reply(invocation, type, value) {
  invocation.return_value(new GLib.Variant(type, [value]))
}

/**
 * Serve the SDK on the real compositor connection. Never replace a running
 * helper, capture the desktop stage or initialize a synthetic pointer.
 */
export default class LeonWindows extends Extension {
  enable() {
    this._object = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this)
    this._object.export(Gio.DBus.session, OBJECT_PATH)
    this._owner = Gio.bus_own_name_on_connection(
      Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.DO_NOT_QUEUE, null, null)
  }

  disable() {
    this._finish?.(false)
    this._revoke()
    if (this._owner) {
      Gio.bus_unown_name(this._owner)
    }
    this._object?.unexport()
    this._object = null
    this._owner = 0
  }

  _revoke() {
    if (this._watch) {
      Gio.bus_unwatch_name(this._watch)
    }
    this._watch = 0
    this._grant = null
    this._pid = null
    this._worker = null
    this._sender = null
  }

  GetVersion() {
    return WINDOW_API
  }

  // The requesting process and the native SDK share a PID. The D-Bus
  // connection that carries the first SDK call owns the grant until exit.
  RequestWindowAccessAsync([pid], invocation) {
    this.RequestProfileAccessAsync([pid, '', ''], invocation)
  }

  RequestProfileAccessAsync([pid, scope, proof], invocation) {
    if (!pid || !available() || this._finish || this._sender) {
      reply(invocation, '(b)', this._pid === pid && !!this._sender && available())
      return
    }

    let worker, grant
    try {
      worker = workerIdentity(pid)
      grant = profileGrant(pid, scope)
    } catch {
      reply(invocation, '(b)', false)
      return
    }

    this._revoke()
    const approve = (file) => {
      this._pid = pid
      this._worker = worker
      this._grant = file
      this._expires = GLib.get_monotonic_time() + CONNECT_US
    }
    if (matchesGrant(grant, scope, proof, pid, worker)) {
      approve(grant)
      reply(invocation, '(b)', true)
      return
    }

    const persistence = grant
      ? ' Remember allows future workers for this local profile. Disable Leon Window Access in Extensions to stop access.'
      : ''
    const dialog = new ModalDialog({ styleClass: 'access-dialog' })
    dialog.contentLayout.add_child(new MessageDialogContent({
      title: 'Allow window access?',
      description: `${worker.executable} (PID ${pid}) wants to read window titles, capture individual windows and switch focus. Check the PID shown by Leon.${persistence}`
    }))
    const finish = (allow, persist = false) => {
      if (this._finish !== finish) {
        return
      }
      this._finish = null
      GLib.source_remove(timer)
      Gio.bus_unwatch_name(watch)
      dialog.close()
      if (allow) {
        try {
          const current = workerIdentity(pid)
          if (current.started !== worker.started || current.executable !== worker.executable) {
            throw new Error('The worker changed during approval.')
          }
          if (persist) {
            remember(grant)
          }
          approve(persist ? grant : null)
        } catch {
          allow = false
        }
      }
      reply(invocation, '(b)', allow)
    }
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REQUEST_MS, () => {
      finish(false)
      return GLib.SOURCE_REMOVE
    })
    const watch = Gio.bus_watch_name_on_connection(Gio.DBus.session,
      invocation.get_sender(), Gio.BusNameWatcherFlags.NONE, null, () => finish(false))
    this._finish = finish
    dialog.addButton({ label: 'Deny', key: Clutter.KEY_Escape, action: () => finish(false) })
    dialog.addButton({ label: 'Allow once', action: () => finish(true) })
    if (grant) {
      dialog.addButton({ label: 'Remember', action: () => finish(true, true) })
    }
    if (!dialog.open()) {
      finish(false)
    }
  }

  async _authorize(invocation, action) {
    const sender = invocation.get_sender()
    try {
      if (this._grant && !this._grant.query_exists(null)) {
        this._revoke()
      }
      if (!this._pid || !available()) {
        throw new Error('The desktop is unavailable or access has not been granted.')
      }
      if (!this._sender) {
        const response = await Gio.DBus.session.call(
          DBUS, '/org/freedesktop/DBus', DBUS, 'GetConnectionUnixProcessID',
          new GLib.Variant('(s)', [sender]), null, Gio.DBusCallFlags.NONE, 500, null)
        if (response.deepUnpack()[0] !== this._pid || !available() || this._sender ||
            GLib.get_monotonic_time() > this._expires) {
          throw new Error('The caller is not the approved worker.')
        }
        const current = workerIdentity(this._pid)
        if (current.started !== this._worker.started || current.executable !== this._worker.executable) {
          throw new Error('The worker changed during approval.')
        }
        this._sender = sender
        this._watch = Gio.bus_watch_name_on_connection(
          Gio.DBus.session, sender, Gio.BusNameWatcherFlags.NONE, null, () => this._revoke())
      }
      if (sender !== this._sender) {
        throw new Error('The caller is not the approved connection.')
      }
      await action()
    } catch (error) {
      invocation.return_dbus_error(`${BUS_NAME}.Unavailable`, error.message)
    }
  }

  GetRectsAsync(_, invocation) {
    return this._authorize(invocation, () => {
      const actors = global.get_window_actors().filter((actor) => actor.meta_window)
      const windows = global.display.sort_windows_by_stacking(actors.map((actor) => actor.meta_window))
      const rects = windows.map((window, stacking) => {
        const frame = window.get_frame_rect()
        const buffer = window.get_buffer_rect()
        return {
          id: window.get_stable_sequence(), pid: window.get_pid(), title: window.get_title() ?? '',
          x: frame.x, y: frame.y, w: frame.width, h: frame.height,
          buffer_x: buffer.x, buffer_y: buffer.y, stacking,
          focused: global.display.focus_window === window, minimized: window.minimized,
          visible: !!window.get_compositor_private()?.visible && !window.minimized
        }
      })
      reply(invocation, '(s)', JSON.stringify(rects))
    })
  }

  ActivateAsync([id], invocation) {
    return this._authorize(invocation, () => {
      const window = targetActor(id)?.meta_window
      if (!window) {
        reply(invocation, '(b)', false)
        return
      }
      window.activate(global.get_current_time())
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
        reply(invocation, '(b)', available() && this._sender === invocation.get_sender() &&
          global.display.focus_window === window)
        return GLib.SOURCE_REMOVE
      })
    })
  }

  CaptureWindowAsync([id, pid], invocation) {
    return this._authorize(invocation, async () => {
      const actor = targetActor(id)
      const window = actor?.meta_window
      if (!pid || !window || window.get_pid() !== pid || window.minimized || !actor.visible) {
        throw new Error('The selected window is unavailable.')
      }

      // GTK decorations can extend beyond the logical frame. Only encode
      // the requested window's content and never paint the whole stage.
      const frame = window.get_frame_rect()
      const buffer = window.get_buffer_rect()
      const scale = actor.get_resource_scale()
      const x = Math.round((frame.x - buffer.x) * scale)
      const y = Math.round((frame.y - buffer.y) * scale)
      const width = Math.round(frame.width * scale)
      const height = Math.round(frame.height * scale)
      if (!Number.isFinite(scale) || scale <= 0 || x < 0 || y < 0 ||
          width <= 0 || height <= 0 || width * height > MAX_BYTES / 2) {
        throw new Error('Invalid window geometry.')
      }
      const texture = paintWindow(actor)
      if (!texture || x + width > texture.get_width() || y + height > texture.get_height()) {
        throw new Error('The window content does not match its frame.')
      }

      const stream = Gio.MemoryOutputStream.new_resizable()
      try {
        await Shell.Screenshot.composite_to_stream(texture, x, y, width, height, 1, null, 0, 0, 1, stream)
        stream.close(null)
        const current = window.get_frame_rect()
        if (!available() || invocation.get_sender() !== this._sender || actor !== targetActor(id) ||
            window.minimized || window.get_pid() !== pid || actor.get_resource_scale() !== scale ||
            current.x !== frame.x || current.y !== frame.y || current.width !== frame.width ||
            current.height !== frame.height || stream.get_data_size() > MAX_BYTES) {
          throw new Error('The selected window changed during capture.')
        }
        reply(invocation, '(s)', GLib.base64_encode(stream.steal_as_bytes().get_data()))
      } finally {
        if (!stream.is_closed()) {
          stream.close(null)
        }
      }
    })
  }
}
